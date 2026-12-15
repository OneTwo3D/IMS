/**
 * THE OPERATOR STEP THAT RE-POINTS STOREFRONT TAX-RATE MAPPINGS AT ACTIVE IMS RATES (npm run tax:mapping-repoint).
 *
 * A mapping row names the IMS rate a WooCommerce rate id resolves to. When it names an inactive or re-key-replaced rate (lib/tax/storefront-mapping-readiness.ts lists them), the operator picks, per
 * WooCommerce rate, the ACTIVE IMS rate it should map to; this applies that choice. THE OWNER DECIDES THE TARGETS: nothing here chooses one.
 *
 *   planStorefrontMappingRepoint   PURE. The choices (`<woo rate id>=<IMS rate id>`) and a snapshot -> one row per choice, each either OK or REFUSED with a closed code, and a digest.
 *   applyStorefrontMappingRepoint  WRITES, and only for the digest of the plan the operator saw. One transaction: the Xero tax-code lock, the mapping write lock, each target row locked
 *                                  (lockTaxRateForEdit, which also refuses a replaced rate), the plan re-made from what is locked and compared with the digest, then every row re-pointed through
 *                                  repointStorefrontTaxMapping (which clears the ownership stamp) and ONE ActivityLog row per mapping, in the same transaction. All or nothing.
 *
 * REFUSED, never overridden: the mapping does not exist; the target does not exist, is inactive, was replaced by a re-key, is purchase-only or reverse charge; or its Xero tax type differs from the
 * rate the mapping names now (a re-point may only swap a duplicate, never change the code a line posts on). A re-pointed row is UNADOPTED afterwards: run `npm run woo:tax-plan -- --adopt` to stamp it
 * against the live store rate (that step reads WooCommerce and sends nothing).
 *
 * Dry run is the default of the command; the library never writes unless `apply` is passed with the digest.
 */
import { createHash } from 'node:crypto'

import { lockTaxCodeWrites } from '@/lib/tax/retired-tax-code-guard'
import { lockTaxRateForEdit, TaxRateReplacedError } from '@/lib/tax/tax-rate-replaced'
import { lockStorefrontMappingWrites, repointStorefrontTaxMapping } from '@/lib/tax/storefront-mapping-write'

export const REPOINT_REFUSALS = {
  NO_SUCH_MAPPING: 'no WooCommerce mapping has this store rate id',
  TARGET_MISSING: 'the target IMS rate does not exist',
  TARGET_INACTIVE: 'the target IMS rate is inactive',
  TARGET_REPLACED: 'the target IMS rate was replaced by a tax re-key',
  TARGET_NOT_FOR_SALES: 'the target IMS rate is purchase-only or reverse charge',
  XERO_TYPE_DIFFERS: 'the target IMS rate has another Xero tax type than the rate the mapping names now, so the code invoices post on would change',
  DUPLICATE_CHOICE: 'the store rate id is chosen more than once',
  ALREADY_THERE: 'the mapping already names this rate (nothing to change)',
} as const
export type RepointRefusal = keyof typeof REPOINT_REFUSALS

export type RepointChoice = { externalTaxRateId: string; targetTaxRateId: string }
export type RepointRate = { id: string; name: string; active: boolean; replacedById: string | null; accountingTaxType: string | null; usedFor: string; reverseCharge: boolean }
export type RepointMapping = { externalTaxRateId: string; externalName: string; taxRateId: string }
export type RepointRow = {
  externalTaxRateId: string
  externalName: string | null
  fromTaxRateId: string | null
  fromName: string | null
  toTaxRateId: string
  toName: string | null
  xeroTaxType: string | null
  refusal: RepointRefusal | null
}
export type RepointPlan = { rows: RepointRow[]; digest: string; applicable: number; refused: number }

/** `<woo id>=<ims rate id>` choices -> typed; null on a malformed one. */
export function parseRepointChoices(args: readonly string[]): RepointChoice[] | null {
  const out: RepointChoice[] = []
  for (const arg of args) {
    const m = /^([0-9A-Za-z_-]+)=([0-9A-Za-z_-]+)$/.exec(arg)
    if (m === null) return null
    out.push({ externalTaxRateId: m[1]!, targetTaxRateId: m[2]! })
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
    const to = rateBy.get(choice.targetTaxRateId) ?? null
    let refusal: RepointRefusal | null = null
    if (seen.has(choice.externalTaxRateId)) refusal = 'DUPLICATE_CHOICE'
    else if (mapping === null) refusal = 'NO_SUCH_MAPPING'
    else if (to === null) refusal = 'TARGET_MISSING'
    else if (to.replacedById !== null) refusal = 'TARGET_REPLACED'
    else if (!to.active) refusal = 'TARGET_INACTIVE'
    else if (to.reverseCharge || (to.usedFor !== 'BOTH' && to.usedFor !== 'SALES')) refusal = 'TARGET_NOT_FOR_SALES'
    else if (to.accountingTaxType === null || from === null || from.accountingTaxType !== to.accountingTaxType) refusal = 'XERO_TYPE_DIFFERS'
    else if (mapping.taxRateId === to.id) refusal = 'ALREADY_THERE'
    seen.add(choice.externalTaxRateId)
    return {
      externalTaxRateId: choice.externalTaxRateId, externalName: mapping?.externalName ?? null,
      fromTaxRateId: mapping?.taxRateId ?? null, fromName: from?.name ?? null,
      toTaxRateId: choice.targetTaxRateId, toName: to?.name ?? null, xeroTaxType: to?.accountingTaxType ?? null, refusal,
    }
  })
  const digest = createHash('sha256').update(JSON.stringify(rows.map((r) => [r.externalTaxRateId, r.fromTaxRateId, r.toTaxRateId, r.refusal]))).digest('hex')
  return { rows, digest, applicable: rows.filter((r) => r.refusal === null).length, refused: rows.filter((r) => r.refusal !== null).length }
}

type Tx = {
  shoppingTaxRateMapping: { findMany(args: { where: { connector: string } }): Promise<RepointMapping[]> }
  taxRate: { findMany(args: { select: Record<string, true> }): Promise<RepointRate[]>; findUnique: unknown }
  $executeRaw: unknown
  $queryRaw: unknown
  activityLog: unknown
}
export type RepointDb = { $transaction<T>(fn: (tx: never) => Promise<T>): Promise<T> } & Pick<Tx, 'shoppingTaxRateMapping' | 'taxRate'>

async function snapshot(client: Pick<Tx, 'shoppingTaxRateMapping' | 'taxRate'>): Promise<{ mappings: RepointMapping[]; rates: RepointRate[] }> {
  const [mappings, rates] = await Promise.all([
    client.shoppingTaxRateMapping.findMany({ where: { connector: 'woocommerce' } }),
    client.taxRate.findMany({ select: { id: true, name: true, active: true, replacedById: true, accountingTaxType: true, usedFor: true, reverseCharge: true } }),
  ])
  return { mappings: mappings.map((m) => ({ externalTaxRateId: m.externalTaxRateId, externalName: m.externalName, taxRateId: m.taxRateId })), rates }
}

/** Read-only: the plan for the choices. */
export async function previewStorefrontMappingRepoint(db: RepointDb, choices: readonly RepointChoice[]): Promise<RepointPlan> {
  const { mappings, rates } = await snapshot(db)
  return planStorefrontMappingRepoint(choices, mappings, rates)
}

export type RepointApplyResult =
  | { outcome: 'APPLIED'; plan: RepointPlan; repointed: number }
  | { outcome: 'REFUSED'; code: 'NOTHING_CHOSEN' | 'PLAN_HAS_REFUSALS' | 'DIGEST_MISMATCH'; plan: RepointPlan }

/** Writes the plan whose digest the operator passed, or nothing. Any refused row refuses the whole run. */
export async function applyStorefrontMappingRepoint(db: RepointDb, choices: readonly RepointChoice[], confirm: string, actorUserId: string | null = null): Promise<RepointApplyResult> {
  if (choices.length === 0) return { outcome: 'REFUSED', code: 'NOTHING_CHOSEN', plan: planStorefrontMappingRepoint([], [], []) }
  return db.$transaction(async (txNever) => {
    const tx = txNever as unknown as Tx
    // THE ORDER (tests/tax/storefront-mapping-lock-order-census.test.ts): the Xero tax-code lock, the mapping write lock, then the rate rows, each target in id order.
    await lockTaxCodeWrites(tx)
    await lockStorefrontMappingWrites(tx as never)
    const targets = [...new Set(choices.map((c) => c.targetTaxRateId))].sort()
    for (const id of targets) {
      try { await lockTaxRateForEdit(tx, id, {}) } catch (error) { if (!(error instanceof TaxRateReplacedError)) throw error /* a replaced target: the re-made plan below refuses it with its own code */ }
    }
    const { mappings, rates } = await snapshot(tx)
    const plan = planStorefrontMappingRepoint(choices, mappings, rates)
    if (plan.refused > 0) return { outcome: 'REFUSED' as const, code: 'PLAN_HAS_REFUSALS' as const, plan }
    if (plan.digest !== confirm) return { outcome: 'REFUSED' as const, code: 'DIGEST_MISMATCH' as const, plan }
    for (const row of plan.rows) {
      await repointStorefrontTaxMapping(tx as never, { connector: 'woocommerce', externalTaxRateId: row.externalTaxRateId }, row.toTaxRateId)
      await (tx.activityLog as { create(args: { data: Record<string, unknown> }): Promise<unknown> }).create({
        data: {
          userId: actorUserId, entityType: 'SETTING', entityId: null, action: 'storefront_tax_mapping_repointed', tag: 'sync', level: 'INFO',
          description: `WooCommerce tax rate ${row.externalTaxRateId} (${row.externalName ?? ''}) re-pointed from IMS rate "${row.fromName ?? ''}" to active rate "${row.toName ?? ''}" (Xero tax type ${row.xeroTaxType ?? ''}); ownership stamp cleared, adopt again`,
          metadata: { externalTaxRateId: row.externalTaxRateId, fromTaxRateId: row.fromTaxRateId, toTaxRateId: row.toTaxRateId, xeroTaxType: row.xeroTaxType, planDigest: plan.digest },
        },
      })
    }
    return { outcome: 'APPLIED' as const, plan, repointed: plan.rows.length }
  })
}
