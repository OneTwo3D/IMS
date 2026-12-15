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

export type ArmedPaymentMap = {
  /** The DATABASE's clock when the map was armed (use it to scope "documents since"). */
  armedAt: string
  /** Idempotent; safe to call from a `finally`/afterEach even after a failure. */
  restore: () => Promise<void>
}

/** Arm `mapJson` as the payment-account map and return how to restore the previous value. */
export async function armPaymentAccountMap(mapJson: string): Promise<ArmedPaymentMap> {
  assertE2eDatabase('armPaymentAccountMap')
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  let prior: string | null
  let armedAt: string
  try {
    prior = (await db.query<{ value: string }>(`select value from settings where key = $1`, [PAYMENT_ACCOUNT_MAP_KEY])).rows[0]?.value ?? null
    await db.query(
      `insert into settings (key, value, "updatedAt") values ($1, $2, now())
       on conflict (key) do update set value = excluded.value, "updatedAt" = now()`,
      [PAYMENT_ACCOUNT_MAP_KEY, mapJson],
    )
    armedAt = (await db.query<{ now: Date }>(`select now() as now`)).rows[0].now.toISOString()
  } finally {
    await db.end()
  }
  let restored = false
  return {
    armedAt,
    restore: async () => {
      if (restored) return
      assertE2eDatabase('restorePaymentAccountMap')
      const c = new Client({ connectionString: process.env.DATABASE_URL })
      await c.connect()
      try {
        const action = paymentMapRestoreAction(prior)
        if (action.kind === 'delete') await c.query(`delete from settings where key = $1`, [PAYMENT_ACCOUNT_MAP_KEY])
        else {
          await c.query(
            `insert into settings (key, value, "updatedAt") values ($1, $2, now())
             on conflict (key) do update set value = excluded.value, "updatedAt" = now()`,
            [PAYMENT_ACCOUNT_MAP_KEY, action.value],
          )
        }
        restored = true
      } finally {
        await c.end()
      }
    },
  }
}
