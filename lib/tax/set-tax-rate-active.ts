/**
 * THE OPERATOR STEP THAT SWITCHES A TAX RATE ON (npm run tax:rate-set-active): the same write as the Settings > Accounting > Tax rates edit of the `active` flag (updateTaxRate in app/actions/settings.ts),
 * for a rate the login-gated screen cannot be used for (a stage reinstall, an owner-decided reactivation such as "Taxes & Duties").
 *
 * It takes the same locks and runs the same steps, in the same order, as updateTaxRate does when only `active` is edited:
 *   1. the Xero tax-code selection lock (lockTaxCodeWrites), then the rate row lock (lockTaxRateForEdit), which REFUSES a rate a tax re-key replaced (TaxRateReplacedError);
 *   2. the update of `active`, and the refresh of mutable (draft) document tax snapshots for the rate (a no-op for an unchanged percentage, kept so the steps are the same);
 *   3. after the commit: the ActivityLog row (tag `settings`, action `updated`, as the UI writes it), then maybeQueueTaxRateSync. That producer is RETIRED (the accounting system masters tax rates, lib/accounting/tax-rate-master.ts):
 *      it queues nothing and returns the refusal, which is logged (`tax_rate_sync_refused_master`) only for a rate with components, exactly as the UI does. No Xero write is made or queued, on stage or anywhere.
 * No accounting tax type is changed, so the live Xero TaxType validation of updateTaxRate (which runs only when a type is being written) does not apply.
 *
 *   previewSetTaxRateActive  READ ONLY: what would change, or why it is refused.
 *   applySetTaxRateActive    WRITES (one transaction for the rate and the snapshot refresh; the follow-up rows after it).
 */
import { lockTaxCodeWrites } from '@/lib/tax/retired-tax-code-guard'
import { lockTaxRateForEdit, TaxRateReplacedError } from '@/lib/tax/tax-rate-replaced'
import { refreshMutableDocumentTaxSnapshotsForRate } from '@/lib/tax/document-tax-snapshot-refresh'
import { maybeQueueTaxRateSync } from '@/lib/accounting/tax-rate-sync-trigger'

export const SET_ACTIVE_REFUSALS = {
  NO_SUCH_RATE: 'no tax rate has this id',
  NO_SUCH_OPERATOR: 'no active IMS user has this email',
  REPLACED: 'the rate was replaced by a tax re-key and is read-only (edit its replacement)',
  ALREADY_ACTIVE: 'the rate is already active (nothing to change)',
} as const
export type SetActiveRefusal = keyof typeof SET_ACTIVE_REFUSALS

export type SetActiveRateFacts = { id: string; name: string; active: boolean; rate: string; accountingTaxType: string | null; countryCode: string | null; replacedById: string | null }
export type SetActivePlan = { refusal: SetActiveRefusal | null; rate: SetActiveRateFacts | null; operatorUserId: string | null }

type RateRow = { id: string; name: string; active: boolean; rate: { toString(): string } | string; accountingTaxType: string | null; countryCode: string | null; replacedById: string | null }
type Reader = {
  taxRate: { findUnique(args: { where: { id: string }; select: Record<string, true> }): Promise<RateRow | null> }
  user: { findUnique(args: { where: { email: string }; select: { id: true; active: true } }): Promise<{ id: string; active: boolean } | null> }
}
export type SetActiveDb = Reader & { $transaction<T>(fn: (tx: never) => Promise<T>): Promise<T> }

const SELECT = { id: true, name: true, active: true, rate: true, accountingTaxType: true, countryCode: true, replacedById: true } as const
const facts = (r: RateRow): SetActiveRateFacts => ({ ...r, rate: r.rate.toString() })

async function plan(client: Reader, id: string, operatorEmail: string): Promise<SetActivePlan> {
  const [row, user] = await Promise.all([
    client.taxRate.findUnique({ where: { id }, select: SELECT }),
    client.user.findUnique({ where: { email: operatorEmail.trim().toLowerCase() }, select: { id: true, active: true } }),
  ])
  const rate = row === null ? null : facts(row)
  const operatorUserId = user !== null && user.active ? user.id : null
  const refusal: SetActiveRefusal | null = rate === null ? 'NO_SUCH_RATE' : operatorUserId === null ? 'NO_SUCH_OPERATOR' : rate.replacedById !== null ? 'REPLACED' : rate.active ? 'ALREADY_ACTIVE' : null
  return { refusal, rate, operatorUserId }
}

export async function previewSetTaxRateActive(db: Reader, id: string, operatorEmail: string): Promise<SetActivePlan> {
  return plan(db, id, operatorEmail)
}

export type SetActiveResult =
  | { outcome: 'APPLIED'; rate: SetActiveRateFacts; followUp: 'ok' | { failed: string } }
  | { outcome: 'REFUSED'; code: SetActiveRefusal }

type Tx = Reader & {
  taxRate: Reader['taxRate'] & { update(args: { where: { id: string }; data: { active: boolean }; select: { id: true; name: true; rate: true } }): Promise<{ id: string; name: string; rate: { toString(): string } | string }> }
  activityLog: { create(args: { data: Record<string, unknown> }): Promise<unknown> }
}

export async function applySetTaxRateActive(db: SetActiveDb, id: string, operatorEmail: string): Promise<SetActiveResult> {
  const email = operatorEmail.trim().toLowerCase()
  let committed: { rate: SetActiveRateFacts; operatorUserId: string; summary: unknown } | null = null
  try {
    const refused = await db.$transaction(async (txNever) => {
      const tx = txNever as unknown as Tx
      await lockTaxCodeWrites(tx)
      // The row lock refuses a replaced rate (TaxRateReplacedError); the plan is re-made under it, so what is checked is what is written.
      await lockTaxRateForEdit(tx, id, { active: true })
      const p = await plan(tx, id, email)
      if (p.refusal !== null || p.rate === null || p.operatorUserId === null) return p.refusal ?? 'NO_SUCH_RATE'
      const updated = await tx.taxRate.update({ where: { id }, data: { active: true }, select: { id: true, name: true, rate: true } })
      const summary = await refreshMutableDocumentTaxSnapshotsForRate(tx as never, { oldRate: { id: p.rate.id, name: p.rate.name, rate: p.rate.rate }, newRate: { id: updated.id, name: updated.name, rate: updated.rate.toString() } })
      committed = { rate: { ...p.rate, active: true }, operatorUserId: p.operatorUserId, summary }
      return null
    }) as SetActiveRefusal | null
    if (refused !== null) return { outcome: 'REFUSED', code: refused }
  } catch (e) {
    if (e instanceof TaxRateReplacedError) return { outcome: 'REFUSED', code: 'REPLACED' }
    throw e
  }
  const done = committed as { rate: SetActiveRateFacts; operatorUserId: string; summary: unknown } | null
  if (done === null) return { outcome: 'REFUSED', code: 'NO_SUCH_RATE' }
  // POST-COMMIT, as in updateTaxRate: the rate is durable; a failing follow-up step is reported, never a failed switch-on.
  let followUp: 'ok' | { failed: string } = 'ok'
  try {
    await (db as unknown as Tx).activityLog.create({
      data: {
        userId: done.operatorUserId, entityType: 'SETTING', entityId: id, tag: 'settings', level: 'INFO', action: 'updated',
        description: `Updated tax rate: ${done.rate.name} (switched on by tax:rate-set-active)`,
        metadata: { ...(done.summary as object), active: true, previouslyActive: false, via: 'tax:rate-set-active' },
      },
    })
    const withComponents = await (db as unknown as { taxRate: { findUnique(args: unknown): Promise<{ id: string; name: string; accountingTaxType: string | null; components: Array<{ name: string; rate: { toString(): string }; compoundOnPrevious: boolean; accountingTaxType: string | null; active: boolean }> } | null> } }).taxRate.findUnique({
      where: { id },
      select: { id: true, name: true, accountingTaxType: true, components: { select: { name: true, rate: true, compoundOnPrevious: true, accountingTaxType: true, active: true } } },
    })
    if (withComponents !== null) {
      const refusal = await maybeQueueTaxRateSync({
        id: withComponents.id, name: withComponents.name, accountingTaxType: withComponents.accountingTaxType,
        components: withComponents.components.map((c) => ({ name: c.name, rate: Number(c.rate), compoundOnPrevious: c.compoundOnPrevious, accountingTaxType: c.accountingTaxType, active: c.active })),
      })
      if (withComponents.components.length > 0) {
        await (db as unknown as Tx).activityLog.create({
          data: { userId: done.operatorUserId, entityType: 'SETTING', entityId: null, tag: 'settings', level: 'WARNING', action: 'tax_rate_sync_refused_master', description: `Tax rate "${withComponents.name}" was saved in IMS only. ${refusal.message}` },
        })
      }
    }
  } catch (e) {
    followUp = { failed: e instanceof Error ? e.message : 'follow-up failed' }
  }
  return { outcome: 'APPLIED', rate: done.rate, followUp }
}
