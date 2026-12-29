/**
 * IMS↔Xero TaxRate drift sweeper (Phase 2, 0jls5/odvgu).
 *
 * Compares each active IMS TaxRate against the live Xero TaxRate and, on drift,
 * records an alert. Alert-only — no writeback. A rate with active components is
 * matched by name and compared component by component; a single-rate one (no
 * active components) is matched by its tax type code and compared on percentage.
 *
 * The orchestration (`sweepTaxRateDrift`) is dependency-injected so it is fully
 * unit-testable without hitting Xero or the database; `runXeroTaxRateDriftSweep`
 * wires it to the real fetch/db/activity-log/setting deps for the cron.
 */

import { computeSingleRateDrift, computeTaxRateDrift, driftDifferences, formatDriftLines, type ImsSingleTaxRate, type ImsTaxRateProfile, type TaxRateDriftResult } from './tax-rate-drift'
import type { XeroTaxRate } from './tax-rates'
import { parseXeroTaxRateList, type NormalisedXeroTaxRate } from './tax-rate-list'
import { addTaxRateDifferences, type TaxRateDifference } from '@/lib/domain/accounting/tax-rate-difference'

export type DriftSweepItem = {
  taxRateId: string
  name: string
  result: TaxRateDriftResult
  /** Human-readable change lines (empty when status is `equal`). */
  lines: string[]
  /** What the banner shows: each difference as a value here against a value there. */
  differences?: TaxRateDifference[]
}

export type TaxRateDriftSweepResult = {
  checked: number
  drifted: number
  items: DriftSweepItem[]
}

export type TaxRateDriftSweepDeps = {
  /** Active IMS TaxRates with ≥1 active component, as comparison profiles. */
  loadImsProfiles: () => Promise<Array<{ taxRateId: string; profile: ImsTaxRateProfile }>>
  fetchXeroTaxRates: () => Promise<XeroTaxRate[]>
  /** Active IMS TaxRates with no active component that carry a tax type code and are not reverse-charge. */
  loadImsSingleRates?: () => Promise<Array<{ taxRateId: string; rate: ImsSingleTaxRate }>>
  /** The whole validated list (every status), for the by-code comparison of the single rates. */
  fetchXeroTaxTypes?: () => Promise<readonly NormalisedXeroTaxRate[]>
  /** Record a single drifted rate (e.g. write an ActivityLog WARNING). */
  recordDrift: (item: DriftSweepItem) => Promise<void>
  /**
   * The by-CODE check of the scheme posting types (scheme-posting-drift.ts). Runs on every sweep, before the early return for nothing to compare, because a scheme posting type is a different
   * Xero rate from the one the IMS rate is named and coded for. Its items are recorded like any other drift.
   */
  checkSchemePosting?: () => Promise<Array<{ taxRateId: string; name: string; lines: string[]; differences?: TaxRateDifference[] }>>
  /** Stamp the last-checked time so the UI can show "checked N ago". */
  recordCheckedAt?: (at: Date) => Promise<void>
  now?: () => Date
}

function nameKey(name: string): string {
  return name.trim().toLowerCase()
}

export async function sweepTaxRateDrift(deps: TaxRateDriftSweepDeps): Promise<TaxRateDriftSweepResult> {
  // Profiles FIRST, and bail before touching Xero when there are none.
  //
  // This used to be Promise.all([loadImsProfiles(), fetchXeroTaxRates()]), which fires the Xero
  // GET before the profile count is known — so an instance with no IMS tax rates still spent a
  // call every hour to compare nothing against them. That is 24 calls/day out of a cap of 1,000
  // per org per rolling 24h (Xero cut the free tier from 5,000 on 2026-03-02), bought with
  // nothing but the ~100ms the concurrency saved. o3d-e2j.
  //
  // (This holds for the DI sweep itself. The cron wiring, runXeroTaxRateDriftSweep, reads the list once up front because
  // Xero is now the tax-rate master and the stored list must be kept current whether or not IMS has anything to compare.)
  const schemeItems: DriftSweepItem[] = []
  for (const found of (await deps.checkSchemePosting?.()) ?? []) {
    const result: TaxRateDriftResult = { status: 'mismatch', changes: [] }
    const item: DriftSweepItem = { taxRateId: found.taxRateId, name: found.name, result, lines: found.lines, ...(found.differences?.length ? { differences: found.differences } : {}) }
    schemeItems.push(item)
    await deps.recordDrift(item)
  }
  const imsProfiles = await deps.loadImsProfiles()
  const singleRates = (await deps.loadImsSingleRates?.()) ?? []
  if (imsProfiles.length === 0 && singleRates.length === 0) {
    // Still stamp the check: "we looked and there was nothing to compare" is a successful sweep,
    // and leaving the timestamp stale would make the UI report the sweeper as broken.
    if (deps.recordCheckedAt) {
      await deps.recordCheckedAt(deps.now ? deps.now() : new Date())
    }
    return { checked: 0, drifted: schemeItems.length, items: schemeItems }
  }

  const xeroRates = imsProfiles.length > 0 ? await deps.fetchXeroTaxRates() : []
  const xeroByName = new Map<string, XeroTaxRate>()
  for (const rate of xeroRates) xeroByName.set(nameKey(rate.Name), rate)

  const items: DriftSweepItem[] = [...schemeItems]
  let drifted = schemeItems.length
  for (const { taxRateId, profile } of imsProfiles) {
    const xeroRate = xeroByName.get(nameKey(profile.name)) ?? null
    const result = computeTaxRateDrift(profile, xeroRate)
    const differences = driftDifferences(result)
    const item: DriftSweepItem = { taxRateId, name: profile.name, result, lines: formatDriftLines(result), ...(differences.length ? { differences } : {}) }
    items.push(item)
    if (result.status !== 'equal') {
      drifted++
      await deps.recordDrift(item)
    }
  }

  if (singleRates.length > 0) {
    if (!deps.fetchXeroTaxTypes) throw new Error('Single-rate tax rates cannot be compared without the Xero tax type list')
    const taxTypes = await deps.fetchXeroTaxTypes()
    for (const { taxRateId, rate } of singleRates) {
      const { result, lines, differences } = computeSingleRateDrift(rate, taxTypes)
      const item: DriftSweepItem = { taxRateId, name: rate.name, result, lines, ...(differences.length ? { differences } : {}) }
      items.push(item)
      if (result.status !== 'equal') {
        drifted++
        await deps.recordDrift(item)
      }
    }
  }

  if (deps.recordCheckedAt) {
    await deps.recordCheckedAt(deps.now ? deps.now() : new Date())
  }

  return { checked: imsProfiles.length + singleRates.length, drifted, items }
}

export const TAX_RATE_DRIFT_LAST_CHECKED_SETTING = 'xero_tax_rate_drift_last_checked_at'
/** Snapshot of the drifted rates from the most recent completed sweep (JSON). */
export const TAX_RATE_DRIFT_SNAPSHOT_SETTING = 'xero_tax_rate_drift_current'

export type TaxRateDriftSnapshotEntry = {
  taxRateId: string
  name: string
  status: 'mismatch' | 'missing-on-xero'
  lines: string[]
  differences?: TaxRateDifference[]
}

/** Build the drift snapshot (the non-equal items) from a sweep result. */
export function buildDriftSnapshot(result: TaxRateDriftSweepResult): TaxRateDriftSnapshotEntry[] {
  const entries: TaxRateDriftSnapshotEntry[] = []
  for (const item of result.items) {
    if (item.result.status === 'mismatch' || item.result.status === 'missing-on-xero') {
      // One entry per rate: a rate can drift by name (the comparison above) and by its scheme posting code (scheme-posting-drift.ts); the reader keeps the first entry of a rate.
      const same = entries.find((entry) => entry.taxRateId === item.taxRateId)
      if (same) {
        same.lines.push(...item.lines)
        if (item.differences) addTaxRateDifferences((same.differences ??= []), item.differences)
      } else entries.push({ taxRateId: item.taxRateId, name: item.name, status: item.result.status, lines: [...item.lines], ...(item.differences ? { differences: [...item.differences] } : {}) })
    }
  }
  return entries
}

/** The refusal of a Xero tax-rate body that is not exactly the full, well-formed list. Nothing is stored and the stamp is not advanced. */
export class XeroTaxRateListRefusedError extends Error {
  constructor(reason: string) {
    super(`The Xero tax-rate list was not stored (the previous list and the read-sync stamp are unchanged): ${reason}`)
    this.name = 'XeroTaxRateListRefusedError'
  }
}

/** The drift comparison's view of a validated list: what fetchXeroTaxRates has always returned (no DELETED or ARCHIVED rate). */
export function driftViewOfList(rows: readonly NormalisedXeroTaxRate[]): XeroTaxRate[] {
  return rows
    .filter((row) => row.status !== 'DELETED' && row.status !== 'ARCHIVED')
    .map((row) => ({
      Name: row.name,
      ReportTaxType: row.reportTaxType ?? undefined,
      TaxComponents: row.components.map((c) => ({ Name: c.name, Rate: Number(c.rate), IsCompound: c.compound, IsNonRecoverable: c.nonRecoverable })),
      Status: row.status === 'PENDING' ? undefined : row.status,
    }))
}

/**
 * Wire the sweep to the real IMS database, the live Xero API, the activity log, and the tax-rate master store. Used by the
 * cron route.
 *
 * Xero is the tax-rate master, so every run now reads the FULL list (also when IMS has no rate to compare: the store and the
 * read-sync stamp describe the list, not the comparison), validates every row strictly and, only then, replaces the stored list
 * for the connected organisation, its header, the drift snapshot and the last-success stamp in ONE connection-fenced
 * transaction. A body that fails validation is refused as a whole: the previous list stays, the stamp does not advance, and the
 * run errors.
 */
export async function runXeroTaxRateDriftSweep(): Promise<TaxRateDriftSweepResult> {
  const { db } = await import('@/lib/db')
  const { logActivity } = await import('@/lib/activity-log')
  const { fetchXeroTaxRatesBody } = await import('./tax-rates')
  const { captureXeroConnection, withXeroConnectionFence } = await import('./connection-fence')
  const { replaceXeroTaxRateList } = await import('./tax-rate-store')
  // o3d-6thk1 round 3: the snapshot describes the organisation the rates were fetched from. Remember the
  // connection BEFORE the fetch; if it moved, nothing is written (and the last-checked stamp is not
  // advanced, so the next sweep runs against the organisation now connected).
  const connection = await captureXeroConnection()
  if (connection === null) throw new XeroTaxRateListRefusedError('no Xero organisation is connected')

  // The monotonic read stamp: taken BEFORE the GET, it is the stored list's fetchedAt and the stamp of the success time, and it is
  // what orders overlapping sweeps (the store refuses a replacement by a read that started before the stored one).
  const readStartedAt = new Date()
  const body = await fetchXeroTaxRatesBody()
  const parsed = parseXeroTaxRateList(body)
  if (!parsed.ok) {
    console.error(`[xero] tax-rate list refused: ${parsed.reason}`)
    throw new XeroTaxRateListRefusedError(parsed.reason)
  }
  const fetchedRows = parsed.rows
  // Keys this build does not know are dropped (not stored, not digested). Say so once per run, by NAME only, never a value.
  const ignoredCount = parsed.ignored.body.length + parsed.ignored.row.length + parsed.ignored.component.length
  if (ignoredCount > 0) {
    console.warn(`[xero] tax-rate list: ignored unknown keys ${JSON.stringify(parsed.ignored)}`)
    try {
      await logActivity({
        entityType: 'SYSTEM',
        entityId: 'xero-tax-rate-list',
        action: 'xero_tax_rate_unknown_fields',
        tag: 'accounting',
        level: 'WARNING',
        description: `Xero returned tax-rate fields this version of IMS does not know and ignored (names only): ${[...parsed.ignored.body, ...parsed.ignored.row, ...parsed.ignored.component].join(', ')}`,
        metadata: { ignored: parsed.ignored },
      })
    } catch (error) {
      console.warn(`[xero] could not record the ignored tax-rate keys: ${String(error)}`)
    }
  }

  const { loadEuVatSeed } = await import('@/lib/tax/eu-vat-seed')
  const { computeSchemePostingDrift } = await import('./scheme-posting-drift')
  const result = await sweepTaxRateDrift({
    async checkSchemePosting() {
      // Only settings are read (no request): the store configured now, to match the declared mappings against.
      const [{ getWcCredentials }, { normaliseStoreIdentity }] = await Promise.all([import('@/lib/connectors/woocommerce/api'), import('@/lib/connectors/woocommerce/tax-rate-plan')])
      const creds = await getWcCredentials().catch(() => null)
      const { EU_VAT_SEED_APPLIED_SETTING } = await import('@/lib/domain/accounting/eu-vat-settings')
      const [applied, components, rates, mappings] = await Promise.all([
        db.setting.findUnique({ where: { key: EU_VAT_SEED_APPLIED_SETTING }, select: { key: true } }),
        db.taxRateComponent.findMany({ select: { taxRateId: true, rate: true, compoundOnPrevious: true, active: true, sortOrder: true } }),
        db.taxRate.findMany({ select: { id: true, name: true, rate: true, countryCode: true, taxCategory: true, active: true, usedFor: true, reverseCharge: true, schemePostingTaxType: true, reportingCategory: true, accountingTaxType: true } }),
        db.shoppingTaxRateMapping.findMany({ where: { connector: 'woocommerce' }, select: { externalTaxRateId: true, taxRateId: true, storeIdentity: true, externalCountry: true, externalRatePct: true, externalClass: true } }),
      ])
      // No settings screen sets a scheme posting type, so one that is present shows an apply made before the apply was recorded: record it now.
      const unrecorded = applied === null && rates.some((r) => r.schemePostingTaxType !== null)
      if (unrecorded) await db.setting.upsert({ where: { key: EU_VAT_SEED_APPLIED_SETTING }, create: { key: EU_VAT_SEED_APPLIED_SETTING, value: readStartedAt.toISOString() }, update: {} })
      return computeSchemePostingDrift({
        declarationApplied: applied !== null || unrecorded,
        declared: loadEuVatSeed().rates,
        mappings: mappings.map((m) => ({ ...m, externalRatePct: m.externalRatePct.toFixed() })),
        rates: rates.map((r) => ({ taxRateId: r.id, name: r.name, rate: r.rate.toFixed(), countryCode: r.countryCode, taxCategory: r.taxCategory, active: r.active, usedFor: r.usedFor, reverseCharge: r.reverseCharge, accountingTaxType: r.accountingTaxType, reportingCategory: r.reportingCategory, schemePostingTaxType: r.schemePostingTaxType })),
        storeIdentity: creds === null ? null : normaliseStoreIdentity(creds.url),
        xero: fetchedRows,
        componentRates: components.map((c) => ({ ...c, rate: c.rate.toFixed() })),
      })
    },
    async loadImsProfiles() {
      const rows = await db.taxRate.findMany({
        where: { active: true, components: { some: { active: true } } },
        select: {
          id: true,
          name: true,
          components: {
            where: { active: true },
            orderBy: { sortOrder: 'asc' },
            select: { name: true, rate: true, compoundOnPrevious: true },
          },
        },
      })
      return rows.map((row) => ({
        taxRateId: row.id,
        profile: {
          name: row.name,
          components: row.components.map((component) => ({
            name: component.name,
            rate: Number(component.rate),
            compoundOnPrevious: component.compoundOnPrevious,
          })),
        },
      }))
    },
    fetchXeroTaxRates: async () => driftViewOfList(fetchedRows),
    async loadImsSingleRates() {
      // Reverse-charge rates are left out: their lines are posted on the reverse-charge tax type settings, and the rate
      // column is the notional percentage, which Xero's reverse-charge types do not charge.
      const rows = await db.taxRate.findMany({
        where: { active: true, reverseCharge: false, accountingTaxType: { not: null }, components: { none: { active: true } } },
        select: { id: true, name: true, rate: true, accountingTaxType: true, usedFor: true, schemePostingTaxType: true },
      })
      return rows.flatMap((row) => {
        const taxType = row.accountingTaxType?.trim()
        // A scheme rate's lines post on its scheme code, not on this one, and a purchase rate is on no sales invoice.
        const onSalesInvoices = (row.usedFor === 'SALES' || row.usedFor === 'BOTH') && row.schemePostingTaxType === null
        return taxType ? [{ taxRateId: row.id, rate: { name: row.name, taxType, rate: row.rate.toFixed(), onSalesInvoices } }] : []
      })
    },
    fetchXeroTaxTypes: async () => fetchedRows,
    async recordDrift(item) {
      await logActivity({
        entityType: 'SYSTEM',
        entityId: item.taxRateId,
        action: 'tax_rate_drift_detected',
        tag: 'accounting',
        level: 'WARNING',
        description: item.result.status === 'missing-on-xero'
          ? `Tax rate "${item.name}" has no matching rate in Xero`
          : `Tax rate "${item.name}" differs from Xero: ${item.lines.join('; ')}`,
        metadata: {
          taxRateId: item.taxRateId,
          name: item.name,
          status: item.result.status,
          changes: item.result.status === 'mismatch' ? item.result.changes : [],
          lines: item.lines,
        },
      })
    },
    // Note: the last-checked stamp is advanced AFTER the snapshot below, not
    // here, so a snapshot-write failure can't leave an old snapshot marked fresh.
  })

  // Persist an atomic snapshot of THIS sweep's drift set for the UI to read —
  // duration-independent (no activity-log time-window heuristic) and fully
  // replaced each run, so a fixed rate drops out on the next completed sweep.
  const snapshot = JSON.stringify(buildDriftSnapshot(result))
  const checkedAt = readStartedAt
  let staleRefusal: { storedFetchedAt: Date } | null = null
  const fenced = await withXeroConnectionFence(connection, async (tx) => {
    // The master list and its header FIRST: a read older than the stored list is refused, and then nothing of this sweep (snapshot
    // or stamp) is written. Any failure still rolls ALL of it back.
    const replaced = await replaceXeroTaxRateList(tx, { tenantId: connection.tenantId, fetchedAt: checkedAt, rows: fetchedRows })
    if (!replaced.stored) {
      staleRefusal = { storedFetchedAt: replaced.storedFetchedAt }
      return
    }
    await tx.setting.upsert({
      where: { key: TAX_RATE_DRIFT_SNAPSHOT_SETTING },
      create: { key: TAX_RATE_DRIFT_SNAPSHOT_SETTING, value: snapshot },
      update: { value: snapshot },
    })
    // Advance last-checked only after the snapshot AND the list have persisted (same transaction, written last), so the
    // reader's freshness/staleness guard never treats a stale snapshot or a stale list as current.
    await tx.setting.upsert({
      where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING },
      create: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING, value: checkedAt.toISOString() },
      update: { value: checkedAt.toISOString() },
    })
  })
  if (!fenced.ok) console.warn(`[xero] tax-rate drift snapshot and list discarded: ${fenced.error}`)
  const refusal = staleRefusal as { storedFetchedAt: Date } | null
  if (fenced.ok && refusal !== null) {
    // An overlapping sweep that read later has already stored a newer list. Say so (it is not an error: the stored list is current).
    console.warn(`[xero] tax-rate list from the read started ${readStartedAt.toISOString()} not stored: a list from a later read (${refusal.storedFetchedAt.toISOString()}) is already stored`)
    await logActivity({
      entityType: 'SYSTEM',
      entityId: 'xero-tax-rate-list',
      action: 'xero_tax_rate_list_stale_read_refused',
      tag: 'accounting',
      level: 'WARNING',
      description: 'A Xero tax-rate sweep overlapped a later one and its older read was not stored (the newer stored list, snapshot and stamp are unchanged)',
      metadata: { readStartedAt: readStartedAt.toISOString(), storedFetchedAt: refusal.storedFetchedAt.toISOString() },
    })
  }

  return result
}
