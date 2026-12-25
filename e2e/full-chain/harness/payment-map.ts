/**
 * The payment-account map the full-chain rig needs for PAID Woo orders.
 *
 * The WooCommerce importer flags a paid order for a payment registration, and the Xero SALES_INVOICE
 * follow-up then REFUSES the INVOICE_PAYMENT (`payment_account_unmapped`, "no payment account map is
 * configured") when `accounting_payment_account_map` resolves no bank account for the order's
 * method:currency. The parent SALES_INVOICE row is left PENDING, so `externalIdFor(SALES_INVOICE)` times out
 * even though the invoice is in Xero. A spec that creates a paid order and waits for its invoice therefore
 * needs a map for the run, and must put the setting back afterwards.
 *
 * The map is NEVER persistent: a leftover map would make later paid orders register payments whose
 * teardown (voiding the invoice) fails unless the payment is tracked too. `armPaymentAccountMap` returns a
 * restore function for a `finally`, and every DB touch is behind the exact-name e2e database guard.
 */
import { Client } from 'pg'
import { assertE2eDatabase } from './db-guard.ts'

export const PAYMENT_ACCOUNT_MAP_KEY = 'accounting_payment_account_map'
/** The method every harness-created order carries unless a test pins another (see createWcOrder). */
export const DEFAULT_E2E_PAYMENT_METHOD = 'bacs'
/** Demo "Business Bank Account" (GBP); resolvable by code from the synced chart of accounts. */
export const DEFAULT_E2E_BANK_CODE = '090'

/** `{"<method>:*": "<bank code>"}` for each method (wildcard currency). Pure. */
export function buildPaymentAccountMap(methods: readonly string[], bankCode: string = DEFAULT_E2E_BANK_CODE): string {
  const map: Record<string, string> = {}
  for (const m of methods) {
    if (!m.trim()) throw new Error('buildPaymentAccountMap: a payment method must not be blank')
    map[`${m}:*`] = bankCode
  }
  return JSON.stringify(map)
}

/** What to do to put the setting back: delete the row when it did not exist, otherwise rewrite it. Pure. */
export function paymentMapRestoreAction(prior: string | null): { kind: 'delete' } | { kind: 'write'; value: string } {
  return prior === null ? { kind: 'delete' } : { kind: 'write', value: prior }
}

/** Invoice states a paid-order spec may legitimately read right after posting: the payment may or may not have posted in the same drain. DRAFT/VOIDED/DELETED stay failures. */
export const LIVE_INVOICE_STATUSES: readonly string[] = ['AUTHORISED', 'PAID']

/**
 * Backstop for teardown: the payments sitting on invoices THIS run tracked, minus those already tracked.
 * Pair ownership, as for credit-note allocations: a payment is only ever returned when the invoice it settles
 * is one we tracked. Pure.
 */
export function paymentsOnTrackedInvoices(
  invoices: ReadonlyArray<{ InvoiceID?: string; Payments?: ReadonlyArray<{ PaymentID?: string }> }>,
  trackedInvoiceIds: ReadonlySet<string>,
  alreadyTrackedPaymentIds: ReadonlySet<string>,
): Array<{ paymentId: string; invoiceId: string }> {
  const out: Array<{ paymentId: string; invoiceId: string }> = []
  for (const inv of invoices) {
    const invoiceId = inv.InvoiceID?.toLowerCase()
    if (!invoiceId || !trackedInvoiceIds.has(invoiceId)) continue
    for (const pay of inv.Payments ?? []) {
      const paymentId = pay.PaymentID?.toLowerCase()
      if (paymentId && !alreadyTrackedPaymentIds.has(paymentId)) out.push({ paymentId, invoiceId })
    }
  }
  return out
}

/**
 * Compare-and-set restore decision. Put the prior value back only while the row still holds what THIS arm
 * wrote: a late `finally` from a timed-out test (after the afterEach already cleaned up) must not re-arm the
 * map, and nothing may overwrite a value somebody else has since set. Pure.
 */
export function paymentMapRestoreDecision(
  current: string | null,
  wrote: string,
  prior: string | null,
): { kind: 'skip' } | ReturnType<typeof paymentMapRestoreAction> {
  return current === wrote ? paymentMapRestoreAction(prior) : { kind: 'skip' }
}

export type ArmedPaymentMap = {
  /** The DATABASE's clock when the map was armed (use it to scope "documents since"). */
  armedAt: string
  /** Idempotent; compare-and-set; safe to call from a `finally`/afterEach even after a failure. */
  restore: () => Promise<void>
}

async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  try {
    return await fn(db)
  } finally {
    await db.end().catch(() => undefined)
  }
}

/**
 * Arm `mapJson` as the payment-account map and return how to restore the previous value. Clock, read and write
 * happen in ONE transaction, so a failure arms nothing and a caller never holds an armed map without a handle.
 */
export async function armPaymentAccountMap(mapJson: string): Promise<ArmedPaymentMap> {
  assertE2eDatabase('armPaymentAccountMap')
  const { prior, armedAt } = await withDb(async (db) => {
    await db.query('begin')
    try {
      const armedAt = (await db.query<{ now: Date }>(`select now() as now`)).rows[0].now.toISOString()
      const prior = (await db.query<{ value: string }>(`select value from settings where key = $1 for update`, [PAYMENT_ACCOUNT_MAP_KEY])).rows[0]?.value ?? null
      await db.query(
        `insert into settings (key, value, "updatedAt") values ($1, $2, now())
         on conflict (key) do update set value = excluded.value, "updatedAt" = now()`,
        [PAYMENT_ACCOUNT_MAP_KEY, mapJson],
      )
      await db.query('commit')
      return { prior, armedAt }
    } catch (e) {
      await db.query('rollback').catch(() => undefined)
      throw e
    }
  })
  let restored = false
  return {
    armedAt,
    restore: async () => {
      if (restored) return
      assertE2eDatabase('restorePaymentAccountMap')
      await withDb(async (db) => {
        await db.query('begin')
        try {
          const current = (await db.query<{ value: string }>(`select value from settings where key = $1 for update`, [PAYMENT_ACCOUNT_MAP_KEY])).rows[0]?.value ?? null
          const action = paymentMapRestoreDecision(current, mapJson, prior)
          if (action.kind === 'delete') await db.query(`delete from settings where key = $1`, [PAYMENT_ACCOUNT_MAP_KEY])
          else if (action.kind === 'write') {
            await db.query(
              `insert into settings (key, value, "updatedAt") values ($1, $2, now())
               on conflict (key) do update set value = excluded.value, "updatedAt" = now()`,
              [PAYMENT_ACCOUNT_MAP_KEY, action.value],
            )
          }
          await db.query('commit')
        } catch (e) {
          await db.query('rollback').catch(() => undefined)
          throw e
        }
      })
      restored = true
    },
  }
}

/** Delete the map row outright (afterAll backstop; never restores a captured value, which may be a leftover). */
export async function clearPaymentAccountMap(): Promise<void> {
  assertE2eDatabase('clearPaymentAccountMap')
  await withDb((db) => db.query(`delete from settings where key = $1`, [PAYMENT_ACCOUNT_MAP_KEY]))
}

/**
 * CANCEL every INVOICE_PAYMENT row still PENDING on the e2e database (no creation-time bound: the rig's queue is
 * exclusive to the rig, and a payment enqueued by an earlier test must not survive into a later test's drain).
 * PROCESSING rows are left alone: they are in flight and may already be at Xero. A test that is not about
 * payments needs the payment only to be ENQUEUED (so the SALES_INVOICE row can reach SYNCED); left PENDING it
 * would post during a LATER test's drain, untracked, stranding a paid invoice in the shared Demo org. The row's
 * own error text is preserved. Returns the number cancelled.
 */
export async function cancelPendingInvoicePayments(): Promise<number> {
  assertE2eDatabase('cancelPendingInvoicePayments')
  return await withDb(async (db) => {
    const r = await db.query(
      `update accounting_sync_logs
          set status = 'CANCELLED',
              "errorMessage" = 'Abandoned by the full-chain e2e payment-map hook (CANCELLED, not FAILED).'
                || case when "errorMessage" is null or "errorMessage" = '' then ''
                        else ' PRIOR ERROR (preserved): ' || "errorMessage" end
        where connector = 'xero' and type = 'INVOICE_PAYMENT' and status = 'PENDING'`,
    )
    return r.rowCount ?? 0
  })
}
