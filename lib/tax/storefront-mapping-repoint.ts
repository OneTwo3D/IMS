/**
 * THE OPERATOR STEP THAT RE-POINTS (OR DROPS) STOREFRONT TAX-RATE MAPPINGS (npm run tax:mapping-repoint).
 *
 * A mapping row names the IMS rate a WooCommerce rate id resolves to. When it names an inactive or re-key-replaced rate (lib/tax/storefront-mapping-readiness.ts lists them), the operator picks, per
 * WooCommerce rate, the ACTIVE IMS rate it should map to; this applies that choice. THE OWNER DECIDES THE TARGETS: nothing here chooses one. A mapping whose store rate no longer exists (the
 * adoption can never reach it) is DROPPED instead (`--drop <woo id>`), and only while it is unadopted.
 *
 *   planStorefrontMappingRepoint   PURE. The choices and a snapshot -> one row per choice, each either OK or REFUSED with a closed code, and a digest of what the operator saw.
 *   applyStorefrontMappingRepoint  WRITES, and only for the digest of the plan the operator saw. One transaction: the Xero tax-code lock, the mapping write lock, every target rate row locked in ONE
 *                                  statement in id order, the chosen mapping rows locked FOR UPDATE (so a concurrent mapper or import write of the same row waits and is then seen), the plan re-made from
 *                                  what is locked and compared with the digest (the digest covers each row's CURRENT rate, so a row changed meanwhile refuses), then every row re-pointed through
 *                                  repointStorefrontTaxMapping (which clears the ownership stamp) or deleted, and ONE ActivityLog row per mapping in the same transaction. All or nothing.
 *
 * A RE-POINT IS A SWAP OF A TRUE DUPLICATE. The target must be active, not replaced, sales-capable, and equal to the rate the mapping names now (or, when that rate was replaced by a re-key, to the END
 * of its replacement chain, so a mapping can be re-pointed at its own replacement) in Xero tax type, percentage, country (both global counts), reporting category, scheme posting type and compound
 * flag: the order import reads every one of them from the mapped rate. The first field that differs is named in the refusal.
 *
 * A re-pointed row is UNADOPTED afterwards: run `npm run woo:tax-plan -- --adopt` to stamp it against the live store rate (that step reads WooCommerce and sends nothing).
 * Dry run is the default of the command; the library never writes unless `apply` is passed with the digest.
 */
import { createHash } from 'node:crypto'

import { Prisma } from '@/app/generated/prisma/client'
import { lockTaxCodeWrites } from '@/lib/tax/retired-tax-code-guard'
import { endOfReplacementChain, differingRateField, type MappingRateFact } from '@/lib/tax/storefront-mapping-readiness'
import { lockStorefrontMappingWrites, repointStorefrontTaxMapping } from '@/lib/tax/storefront-mapping-write'

export const REPOINT_REFUSALS = {
  NO_SUCH_MAPPING: 'no WooCommerce mapping has this store rate id',
  TARGET_MISSING: 'the target IMS rate does not exist',
  TARGET_INACTIVE: 'the target IMS rate is inactive',
  TARGET_REPLACED: 'the target IMS rate was replaced by a tax re-key',
  TARGET_NOT_FOR_SALES: 'the target IMS rate is purchase-only or reverse charge',
  NOT_A_DUPLICATE: 'the target IMS rate is not a true duplicate of the rate the mapping names now (the differing field is named in the plan line), so the tax an invoice posts would change',
  DUPLICATE_CHOICE: 'the store rate id is chosen more than once',
  ALREADY_THERE: 'the mapping already names this rate (nothing to change)',
  DROP_ADOPTED: 'the mapping is adopted (a live store rate vouched for it); only an unadopted mapping can be dropped',
} as const
export type RepointRefusal = keyof typeof REPOINT_REFUSALS

/** `targetTaxRateId: null` = drop the mapping. */
export type RepointChoice = { externalTaxRateId: string; targetTaxRateId: string | null }
export type RepointRate = MappingRateFact
export type RepointMapping = { externalTaxRateId: string; externalName: string; taxRateId: string; storeIdentity?: string | null }
export type RepointRow = {
  externalTaxRateId: string
  externalName: string | null
  fromTaxRateId: string | null
  fromName: string | null
  /** null = the mapping is dropped. */
  toTaxRateId: string | null
  toName: string | null
  xeroTaxType: string | null
  /** The first field that differs from the rate the mapping names now, when refused as NOT_A_DUPLICATE. */
  differs: string | null
  refusal: RepointRefusal | null
}
export type RepointPlan = { rows: RepointRow[]; digest: string; applicable: number; refused: number }

const ID = '[0-9A-Za-z_-]+'
/** `<woo id>=<ims rate id>` (re-point) and `drop:<woo id>` (drop) -> typed; null on a malformed one. */
export function parseRepointChoices(args: readonly string[]): RepointChoice[] | null {
  const out: RepointChoice[] = []
  for (const arg of args) {
    const m = new RegExp(`^(${ID})=(${ID})$`).exec(arg)
    const d = new RegExp(`^drop:(${ID})$`).exec(arg)
    if (m !== null) out.push({ externalTaxRateId: m[1]!, targetTaxRateId: m[2]! })
    else if (d !== null) out.push({ externalTaxRateId: d[1]!, targetTaxRateId: null })
    else return null
  }
  return out
}

export function planStorefrontMappingRepoint(choices: readonly RepointChoice[], mappings: readonly RepointMapping[], rates: readonly RepointRate[]): RepointPlan {
  const mappingBy = new Map(mappings.map((m) => [m.externalTaxRateId, m] as const))
  const rateBy = new Map(rates.map((r) => [r.id, r] as const))
  const seen = new Set<string>()
  const rows: RepointRow[] = choices.map((choice) => {
    const mapping = mappingBy.get(choice.externalTaxRateId) ?? null
    const from = mapping === null ? null : rateBy.get(mapping.taxRateId) ?? null
    const to = choice.targetTaxRateId === null ? null : rateBy.get(choice.targetTaxRateId) ?? null
    let refusal: RepointRefusal | null = null
    let differs: string | null = null
    if (seen.has(choice.externalTaxRateId)) refusal = 'DUPLICATE_CHOICE'
    else if (mapping === null) refusal = 'NO_SUCH_MAPPING'
    else if (choice.targetTaxRateId === null) { if (mapping.storeIdentity != null) refusal = 'DROP_ADOPTED' }
    else if (to === null) refusal = 'TARGET_MISSING'
    else if (to.replacedById !== null) refusal = 'TARGET_REPLACED'
    else if (!to.active) refusal = 'TARGET_INACTIVE'
    else if (to.reverseCharge || (to.usedFor !== 'BOTH' && to.usedFor !== 'SALES')) refusal = 'TARGET_NOT_FOR_SALES'
    else if (mapping.taxRateId === to.id) refusal = 'ALREADY_THERE'
    else {
      const reference = from === null ? null : endOfReplacementChain(from, rateBy) ?? from
      differs = reference === null ? 'Xero tax type' : differingRateField(reference, to)
      if (differs !== null) refusal = 'NOT_A_DUPLICATE'
    }
    seen.add(choice.externalTaxRateId)
    return {
      externalTaxRateId: choice.externalTaxRateId, externalName: mapping?.externalName ?? null,
      fromTaxRateId: mapping?.taxRateId ?? null, fromName: from?.name ?? null,
      toTaxRateId: choice.targetTaxRateId, toName: to?.name ?? null, xeroTaxType: to?.accountingTaxType ?? null, differs, refusal,
    }
  })
  const digest = createHash('sha256').update(JSON.stringify(rows.map((r) => [r.externalTaxRateId, r.fromTaxRateId, r.toTaxRateId, r.refusal, r.differs]))).digest('hex')
  return { rows, digest, applicable: rows.filter((r) => r.refusal === null).length, refused: rows.filter((r) => r.refusal !== null).length }
}

type Tx = {
  shoppingTaxRateMapping: { findMany(args: { where: { connector: string } }): Promise<RepointMapping[]>; delete(args: { where: { connector_externalTaxRateId: { connector: string; externalTaxRateId: string } } }): Promise<unknown> }
  taxRate: { findMany(args: { select: Record<string, true> }): Promise<Array<Omit<RepointRate, 'rate'> & { rate?: { toString(): string } | string }>> }
  $executeRaw: unknown
  $queryRaw(query: Prisma.Sql): Promise<unknown>
  activityLog: unknown
}
export type RepointDb = { $transaction<T>(fn: (tx: never) => Promise<T>): Promise<T> } & Pick<Tx, 'shoppingTaxRateMapping' | 'taxRate'>

async function snapshot(client: Pick<Tx, 'shoppingTaxRateMapping' | 'taxRate'>): Promise<{ mappings: RepointMapping[]; rates: RepointRate[] }> {
  const [mappings, rates] = await Promise.all([
    client.shoppingTaxRateMapping.findMany({ where: { connector: 'woocommerce' } }),
    client.taxRate.findMany({ select: { id: true, name: true, active: true, replacedById: true, accountingTaxType: true, usedFor: true, reverseCharge: true, rate: true, countryCode: true, reportingCategory: true, schemePostingTaxType: true, isCompound: true } }),
  ])
  return {
    mappings: mappings.map((m) => ({ externalTaxRateId: m.externalTaxRateId, externalName: m.externalName, taxRateId: m.taxRateId, storeIdentity: m.storeIdentity ?? null })),
    rates: rates.map((r) => ({ ...r, rate: r.rate === undefined ? undefined : r.rate.toString() })) as RepointRate[],
  }
}

/** Read-only: the plan for the choices. */
export async function previewStorefrontMappingRepoint(db: RepointDb, choices: readonly RepointChoice[]): Promise<RepointPlan> {
  const { mappings, rates } = await snapshot(db)
  return planStorefrontMappingRepoint(choices, mappings, rates)
}

export type RepointApplyResult =
  | { outcome: 'APPLIED'; plan: RepointPlan; repointed: number }
  | { outcome: 'REFUSED'; code: 'NOTHING_CHOSEN' | 'PLAN_HAS_REFUSALS' | 'DIGEST_MISMATCH'; plan: RepointPlan }

/** Who ran the command, for the activity-log rows (the row's userId is null: there is no signed-in user). */
export type RepointOperator = { osUser: string; host: string } | null

/** Writes the plan whose digest the operator passed, or nothing. Any refused row refuses the whole run. */
export async function applyStorefrontMappingRepoint(db: RepointDb, choices: readonly RepointChoice[], confirm: string, operator: RepointOperator = null): Promise<RepointApplyResult> {
  if (choices.length === 0) return { outcome: 'REFUSED', code: 'NOTHING_CHOSEN', plan: planStorefrontMappingRepoint([], [], []) }
  return db.$transaction(async (txNever) => {
    const tx = txNever as unknown as Tx
    // THE ORDER (tests/tax/storefront-mapping-lock-order-census.test.ts): the Xero tax-code lock, the mapping write lock, then the rate rows (every target in ONE statement, ascending id: the
    // documented multi-row order in lib/tax/writable-tax-rate.ts), then the chosen mapping rows.
    await lockTaxCodeWrites(tx)
    await lockStorefrontMappingWrites(tx as never)
    const targets = [...new Set(choices.flatMap((c) => (c.targetTaxRateId === null ? [] : [c.targetTaxRateId])))]
    if (targets.length > 0) await tx.$queryRaw(Prisma.sql`SELECT id FROM tax_rates WHERE id = ANY(${targets}::text[]) ORDER BY id FOR NO KEY UPDATE`)
    // The shared mapping lock does not exclude another mapping writer (the Sync-page mapper, an import): the row lock does. Its UPDATE waits for this commit, or has committed before the snapshot below.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM shopping_tax_rate_mappings WHERE connector = 'woocommerce' AND "externalTaxRateId" = ANY(${choices.map((c) => c.externalTaxRateId)}::text[]) ORDER BY id FOR UPDATE`)
    const { mappings, rates } = await snapshot(tx)
    const plan = planStorefrontMappingRepoint(choices, mappings, rates)
    if (plan.refused > 0) return { outcome: 'REFUSED' as const, code: 'PLAN_HAS_REFUSALS' as const, plan }
    if (plan.digest !== confirm) return { outcome: 'REFUSED' as const, code: 'DIGEST_MISMATCH' as const, plan }
    for (const row of plan.rows) {
      const key = { connector: 'woocommerce', externalTaxRateId: row.externalTaxRateId }
      if (row.toTaxRateId === null) await tx.shoppingTaxRateMapping.delete({ where: { connector_externalTaxRateId: key } })
      else await repointStorefrontTaxMapping(tx as never, key, row.toTaxRateId)
      await (tx.activityLog as { create(args: { data: Record<string, unknown> }): Promise<unknown> }).create({
        data: {
          userId: null, entityType: 'SETTING', entityId: null, tag: 'sync', level: 'INFO',
          action: row.toTaxRateId === null ? 'storefront_tax_mapping_dropped' : 'storefront_tax_mapping_repointed',
          description: row.toTaxRateId === null
            ? `WooCommerce tax rate ${row.externalTaxRateId} (${row.externalName ?? ''}): unadopted mapping to IMS rate "${row.fromName ?? ''}" dropped (the store rate no longer exists)`
            : `WooCommerce tax rate ${row.externalTaxRateId} (${row.externalName ?? ''}) re-pointed from IMS rate "${row.fromName ?? ''}" to active rate "${row.toName ?? ''}" (Xero tax type ${row.xeroTaxType ?? ''}); ownership stamp cleared, adopt again`,
          metadata: { externalTaxRateId: row.externalTaxRateId, fromTaxRateId: row.fromTaxRateId, toTaxRateId: row.toTaxRateId, xeroTaxType: row.xeroTaxType, planDigest: plan.digest, operator },
        },
      })
    }
    return { outcome: 'APPLIED' as const, plan, repointed: plan.rows.length }
  })
}
