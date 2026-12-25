/**
 * Sync Xero Chart of Accounts → local AccountingAccount table.
 */

import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { xeroGet, xeroGetCached } from './api'
import { refreshXeroBooksLockDate } from './books-lock-date'
import { getSettingValue } from '@/lib/settings-store'
import { XERO_CHART_OF_ACCOUNTS_LAST_SUCCESS_SETTING } from '@/lib/ops/read-sync-liveness-constants'
import { captureXeroConnection, withXeroConnectionFence, XERO_CONNECTION_CHANGED_MESSAGE, type XeroConnectionStamp } from './connection-fence'

const XERO_CONNECTOR = 'xero'

type AccountingAccountResponse = {
  Accounts: Array<{
    AccountID: string
    Code: string
    Name: string
    Type: string
    TaxType: string
    Status: string
    Class: string
  }>
}

export type XeroChartAccount = AccountingAccountResponse['Accounts'][number]

/**
 * Whether a Xero response was answered by the connection captured before the request. The write fence alone cannot see
 * "nothing bound, B answers, nothing bound": it reads null both times. So there must have been a connection to capture, and the
 * one that ANSWERED must be it.
 */
export function xeroAnsweredBy(
  captured: XeroConnectionStamp | null,
  response: { tenantId?: string; connectionGeneration?: string | null },
): boolean {
  return captured !== null && response.tenantId === captured.tenantId && (response.connectionGeneration ?? null) === captured.connectionGeneration
}

/** GET the current chart of accounts (read only). */
export async function fetchXeroChartOfAccounts(): Promise<
  { ok: true; accounts: XeroChartAccount[]; tenantId?: string; connectionGeneration: string | null } | { ok: false; error: string }
> {
  const res = await xeroGet<AccountingAccountResponse>('Accounts')
  if (!res.ok || !res.data || !Array.isArray(res.data.Accounts)) return { ok: false, error: res.error ?? 'Failed to fetch accounts' }
  return { ok: true, accounts: res.data.Accounts, tenantId: res.tenantId, connectionGeneration: res.connectionGeneration ?? null }
}

/**
 * Write a fetched chart into AccountingAccount, inside a transaction the caller holds under the connection fence. ALL-OR-NOTHING:
 * a statement that fails inside an interactive transaction aborts it, so a per-account failure fails the caller's transaction
 * instead of leaving a half-written chart.
 */
export async function storeChartOfAccounts(
  tx: Pick<Prisma.TransactionClient, 'accountingAccount'>,
  accounts: XeroChartAccount[],
  options: { deactivateMissing?: boolean; preserveOmittedFields?: boolean } = {},
): Promise<number> {
  const preserve = options.preserveOmittedFields === true
  for (const acc of accounts) {
    await tx.accountingAccount.upsert({
      where: { connector_externalAccountId: { connector: XERO_CONNECTOR, externalAccountId: acc.AccountID } },
      create: {
        connector: XERO_CONNECTOR,
        externalAccountId: acc.AccountID,
        code: acc.Code ?? null,
        name: acc.Name,
        type: acc.Type,
        taxType: acc.TaxType ?? null,
        active: acc.Status === 'ACTIVE',
        syncedAt: new Date(),
      },
      update: {
        // The scheduled refresh never blanks a stored value because the response OMITTED the key (a missing Code is not "no code");
        // an explicit value, including an explicit null, still applies. The operator's manual refresh keeps the old write-through.
        ...(preserve && acc.Code === undefined ? {} : { code: acc.Code ?? null }),
        name: acc.Name,
        type: acc.Type,
        ...(preserve && acc.TaxType === undefined ? {} : { taxType: acc.TaxType ?? null }),
        active: acc.Status === 'ACTIVE',
        syncedAt: new Date(),
      },
    })
  }
  // Deactivate accounts that no longer exist in Xero. Only when the caller can stand behind the list being the WHOLE chart:
  // the scheduled refresh cannot (the Accounts endpoint is not paged, but nothing in a 200 response proves it is complete), so
  // it only inserts and updates and leaves deactivation to the operator's manual refresh.
  if (options.deactivateMissing !== false) {
    await tx.accountingAccount.updateMany({
      where: { connector: XERO_CONNECTOR, externalAccountId: { notIn: accounts.map((a) => a.AccountID) } },
      data: { active: false },
    })
  }
  return accounts.length
}

const XERO_ACCOUNT_STATUSES: ReadonlySet<string> = new Set(['ACTIVE', 'ARCHIVED', 'DELETED'])

/**
 * Why a fetched Accounts body is not safe to store, or null. Mirrors exactly what storeChartOfAccounts reads: AccountID and Name
 * (non-empty strings), Type (non-empty string), Status (one of Xero's three values - the upsert turns it into `active`, so an
 * unknown or missing one must not be read as "inactive"), and Code / TaxType (a string when present). An empty list is refused
 * because a real organisation always has accounts; duplicate ids are refused because the upserts would race each other.
 */
export function validateChartResponse(accounts: unknown): string | null {
  if (!Array.isArray(accounts) || accounts.length === 0) return 'the list is empty'
  const seen = new Set<string>()
  for (const [index, raw] of accounts.entries()) {
    const row = raw as Record<string, unknown> | null
    if (!row || typeof row !== 'object') return `row ${index} is not an object`
    for (const field of ['AccountID', 'Name', 'Type'] as const) {
      if (typeof row[field] !== 'string' || (row[field] as string).trim() === '') return `row ${index} has no ${field}`
    }
    if (typeof row.Status !== 'string' || !XERO_ACCOUNT_STATUSES.has(row.Status)) return `row ${index} has an unknown Status`
    for (const field of ['Code', 'TaxType'] as const) {
      if (row[field] !== undefined && row[field] !== null && typeof row[field] !== 'string') return `row ${index} has a non-text ${field}`
    }
    if (seen.has(row.AccountID as string)) return `row ${index} repeats an AccountID`
    seen.add(row.AccountID as string)
  }
  return null
}

/**
 * Pull the chart of accounts from Xero and upsert into AccountingAccount.
 *
 * The SCHEDULED form (recordScheduledSuccess) is non-destructive and its stamp means "a scheduled read succeeded and every row
 * validated". It does NOT mean the list was complete: the Accounts endpoint cannot prove that, so the scheduled path only inserts
 * and updates, and an account removed in Xero stays until an operator's manual refresh deactivates it.
 */
export async function syncChartOfAccounts(
  options: { recordScheduledSuccess?: boolean } = {},
): Promise<{ synced: number; errors: string[] }> {
  // o3d-6thk1 round 3: the connection the fetch is made under is remembered BEFORE it, and the write below is
  // refused if a rebind happened in between (see connection-fence.ts). Without that, a refresh that fetched
  // organisation A could land A's chart AFTER the rebind to B had cleared the cache, and the Sync page would
  // offer A's accounts for B's re-map.
  const connection = await captureXeroConnection()
  const fetched = await fetchXeroChartOfAccounts()
  if (!fetched.ok) return { synced: 0, errors: [fetched.error] }
  if (!xeroAnsweredBy(connection, fetched)) {
    return { synced: 0, errors: [XERO_CONNECTION_CHANGED_MESSAGE] }
  }
  const scheduled = options.recordScheduledSuccess === true
  // A scheduled run never writes from a response that cannot be a real chart. EVERY field the upsert uses is checked for EVERY row
  // before anything is written: one malformed row rejects the whole response (nothing stored, stamp not advanced, run fails).
  if (scheduled) {
    const problem = validateChartResponse(fetched.accounts)
    if (problem) return { synced: 0, errors: [`Xero returned an unusable chart of accounts (${problem}); nothing was stored and the last-success stamp was not advanced`] }
  }
  let fenced
  try {
    fenced = await withXeroConnectionFence(connection, async (tx) => {
      const stored = await storeChartOfAccounts(tx, fetched.accounts, { deactivateMissing: !scheduled, preserveOmittedFields: scheduled })
      // The read-sync last-success stamp is written in THIS transaction, with the chart, and only by the scheduled
      // refresh: an on-demand refresh from the Sync page does not advance it. An empty chart is not a success.
      if (scheduled && stored > 0) {
        const stampedAt = new Date().toISOString()
        await tx.setting.upsert({
          where: { key: XERO_CHART_OF_ACCOUNTS_LAST_SUCCESS_SETTING },
          create: { key: XERO_CHART_OF_ACCOUNTS_LAST_SUCCESS_SETTING, value: stampedAt },
          update: { value: stampedAt },
        })
      }
      return stored
    }, { timeoutMs: 120_000 })
  } catch (e) {
    return { synced: 0, errors: [`Chart of accounts was not stored: ${String(e)}`] }
  }
  if (!fenced.ok) return { synced: 0, errors: [fenced.error] }
  // Refresh the imported books lock date wherever the chart refreshes (scheduled and manual). Best effort: it
  // never throws and never changes this result.
  try {
    await refreshXeroBooksLockDate(await getSettingValue('xero_books_lock_date'))
  } catch { /* best effort: the chart result stands whatever this does */ }
  return { synced: fenced.value, errors: [] }
}

export async function listStoredAccounts(): Promise<Array<{ code: string; name: string; type: string }>> {
  const accounts = await db.accountingAccount.findMany({
    where: { connector: XERO_CONNECTOR, active: true, code: { not: null } },
    select: { code: true, name: true, type: true },
    orderBy: [{ code: 'asc' }],
  })
  return accounts
    .filter((a): a is { code: string; name: string; type: string } => a.code !== null)
    .map((a) => ({ code: a.code, name: a.name, type: a.type }))
}

export async function listStoredBankAccounts(): Promise<Array<{ id: string; code: string | null; name: string }>> {
  const accounts = await db.accountingAccount.findMany({
    where: { connector: XERO_CONNECTOR, active: true, type: 'BANK' },
    select: { externalAccountId: true, code: true, name: true },
    orderBy: [{ name: 'asc' }],
  })
  return accounts.map((a) => ({ id: a.externalAccountId, code: a.code, name: a.name }))
}

/**
 * Get Xero tax rates for mapping UI.
 */
/**
 * Fetch Xero tax rates. LIVE by default because this feeds WRITE paths — auto-link, write-time re-plan,
 * and mapping validation (settings.ts) — where a cached ACTIVE rate that was later archived/changed in
 * Xero would persist a stale TaxType into IMS and break subsequent invoice/bill sync. PASSIVE display
 * reads (the settings/onboarding rate lists) opt into the shared 4h reference cache via
 * `allowCache: true`; the cache is invalidated by `clearXeroReferenceCachePath('TaxRates')`. o3d-r30.
 */
export async function getXeroTaxRates(
  opts?: { allowCache?: boolean },
): Promise<{ taxRates: Array<{ taxType: string; name: string; rate: number }> } | null> {
  const res = opts?.allowCache
    ? await xeroGetCached<{ TaxRates: Array<{ TaxType: string; Name: string; EffectiveRate: number; Status: string }> }>('TaxRates')
    : await xeroGet<{ TaxRates: Array<{ TaxType: string; Name: string; EffectiveRate: number; Status: string }> }>('TaxRates')
  if (!res.ok || !res.data) return null

  return {
    taxRates: res.data.TaxRates
      .filter(t => t.Status === 'ACTIVE')
      .map(t => ({ taxType: t.TaxType, name: t.Name, rate: t.EffectiveRate })),
  }
}
