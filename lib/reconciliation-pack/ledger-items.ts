/**
 * ITEMS R6, R10 AND R11: THE LEDGER ITEMS, FROM THE SETTLED AS-OF BASIS.
 *
 * Both compare IMS with the Xero ledger for ONE cycle date D, from stored snapshots only: no vendor call, no write, no "latest
 * snapshot on or before now". They run last, after the liveness bracket is closed, on the basis that settleAsOfBasis returned (the
 * stored evidence is unchanged since it was read inside the bracket and the Xero balance-snapshot stream was fresh and unmoved at
 * both liveness reads). An unavailable basis never reaches here as numbers: it is the item's inconclusive result.
 *
 *   R6   the IMS inventory sub-ledger as of D, against Xero Inventory plus Allocated Inventory, within GBP 1 (owner decision D1),
 *        by the existing pure evaluator (evaluateAccountGlReconciliation, unchanged) and the pack's own comparison, which must
 *        agree. At P1 the strict figure is RECORDED; the P1 pass rule belongs to R5 (D2), so R6 does not decide the P1 verdict.
 *   R10  (a) the same inventory comparison, and the Stock in Transit movement of the cycle day against the transit sub-ledger
 *        movement, each within GBP 1; (b) depends on whether IMS is due to post, and each sync-log row that breaks it is an identity
 *        on the IMS side only, so one is a finding, listed by its id.
 *        P1, and P2 while Xero is HELD: ZERO IMS-originated writes to Xero since the first load began (D5).
 *        P2 once Xero is LIVE (xero-switch.ts): no write by a row created before the live-from instant, and every row created from
 *        it has a confirmed outcome (a SYNCED row that must name a Xero document does, and no row is still PROCESSING from before
 *        the end of D). Only the offending rows are read. FAILED rows are not repeated here: the invariant report raises each as
 *        the warning accounting_sync_failed (within the sync-log retention window), which R15 requires to be accepted in writing.
 *        P2 with the switch neither clearly held nor clearly live: inconclusive.
 *        COGS AND UNEARNED REVENUE have no amount comparison here. While nothing IMS sends may reach Xero, (b) is their test.
 *        Once IMS posts, R15 judges them, and only this far. COGS: the Xero movement of the account over the latest stored balance
 *        window against the COGS sub-ledger (cogs_gl_subledger_mismatch), and, only when that ran, the queued journals against the
 *        sub-ledger (cogs_subledger_queued_journal_mismatch). A comparison that could not run is an INFO finding
 *        (cogs_gl_comparison_unavailable), which R15 and the gate do not count: the nightly check shows it. Unearned Revenue:
 *        order-level checks on IMS's own records; the balance of the account in Xero is compared with nothing.
 *
 *   R11  (P2 only; at P0 and P1 it is not-applicable and nothing is read) the stored Stock in Transit balance of Xero for D against the WHOLE transit
 *        sub-ledger of IMS to D (transit-schedule.ts: open orders, non-open orders still holding transit, and the refund-in-transit leg), within GBP 1 inclusive, AND the transit account must not be the allocated (or
 *        any other control) account: a shared code makes the balance not the transit account's own, so nothing is compared (the basis is
 *        unavailable when transit shares with Allocated Inventory; any other sharing is SOURCE_UNREADABLE here). The sub-ledger must be
 *        recorded as covering every open order (NO_POPULATION_RECORD otherwise). The non-open orders with a non-zero residue are LISTED by identity
 *        with that residue under outOfPopulation (a finding detail, never judged; their value is in the total).
 *
 * A leg that rests on an account the trial balance omitted without the completeness proof is WITHHELD (GL_LEG_ABSENT), never compared as a zero. The postings
 * leg needs a recorded, VERIFIED first load (NO_POPULATION_RECORD otherwise); a row older than that load's start is listed as out
 * of the population and is never a finding. No bounded scan: the postings are read in full or CAP_EXCEEDED. The module is total:
 * whatever it is handed, it returns an item and never throws.
 */

import { Prisma } from '@/app/generated/prisma/client'
import type { AsOfBasis } from '@/lib/reconciliation-pack/basis'
import { compareItem, outcomeOfComparison, parseDecimalStrict, type CompareResult, type SideRow } from '@/lib/reconciliation-pack/compare'
import { getPackItem, itemApplicability, type PackItemId, type PackReasonCode } from '@/lib/reconciliation-pack/constants'
import { canonicalKey, isKey, type KeyPart } from '@/lib/reconciliation-pack/identity'
import type { ImsRead, ImsReadOptions } from '@/lib/reconciliation-pack/ims-readers'
import { evaluateAccountGlReconciliation } from '@/lib/domain/accounting/account-gl-reconciliation'
import { buildTransitSchedule, TRANSIT_BALANCE_KEY, TRANSIT_BALANCE_TOKEN } from '@/lib/reconciliation-pack/transit-schedule'
import type { ItemInput } from '@/lib/reconciliation-pack/report'
import { readXeroSwitchState, type XeroSwitchEnv } from '@/lib/reconciliation-pack/xero-switch'
import type { ReadinessPhase } from '@/lib/ops/readiness-gate-constants'

export const LEDGER_ITEM_IDS = ['R6', 'R10', 'R11'] as const
export type LedgerItemId = (typeof LEDGER_ITEM_IDS)[number]
export function isLedgerItem(id: PackItemId): id is LedgerItemId {
  return (LEDGER_ITEM_IDS as readonly string[]).includes(id)
}

/** The base currency the GBP tolerances are stated in. Any other base currency has no stated tolerance, so nothing is compared. */
export const LEDGER_CURRENCY = 'GBP'

export type LedgerItemContext = {
  phase: ReadinessPhase
  asOf: string
  /** Reads the IMS side in one read-only snapshot (R10's postings leg). Absent = the leg cannot be read. */
  ims?: (options: ImsReadOptions) => Promise<ImsRead>
  /** The Xero switch variables (xero-switch.ts), read by R10 at P2 only. Absent = unreadable; process.env is never consulted here. */
  producerEnv?: XeroSwitchEnv
  /** The clock the live-from instant is judged against. Absent = now. */
  now?: () => Date
}

/** The identities of the two ledger comparisons. Fixed words, not data: they print as they are (a test pins that). */
export const INVENTORY_LEG_TOKEN = 'ledger-inventory-allocated'
export const TRANSIT_LEG_TOKEN = 'ledger-transit-movement'
export const INVENTORY_LEG_KEY: readonly KeyPart[] = [{ kind: 'sku', raw: INVENTORY_LEG_TOKEN }]
export const TRANSIT_LEG_KEY: readonly KeyPart[] = [{ kind: 'sku', raw: TRANSIT_LEG_TOKEN }]

const inconclusive = (id: LedgerItemId, ...reasons: PackReasonCode[]): ItemInput => ({ id, outcome: 'inconclusive', reasons: [...new Set(reasons)], sources: [...getPackItem(id).sources] })

type Dec = Prisma.Decimal
const dec = (value: unknown): Dec | null => parseDecimalStrict(value)

/** The result of one ledger leg: a pair of rows on the same identity, or the closed reasons it cannot be compared. */
type OkLeg = { ok: true; key: readonly KeyPart[]; token: string; ims: string; vendor: string; action: 'balanced' | 'sweep' | 'flag' }
type Leg = OkLeg | { ok: false; reasons: PackReasonCode[] }

/** What a basis must be, field by field, before any number in it is used. The basis is a claim; this is where it is checked. */
type CheckedBasis = { ok: true; basis: AsOfBasis & { available: true } } | { ok: false; reasons: PackReasonCode[] }
function availableBasis(basis: unknown, asOf: string): CheckedBasis {
  const no = (...reasons: PackReasonCode[]): CheckedBasis => ({ ok: false, reasons })
  if (typeof basis !== 'object' || basis === null) return no('SOURCE_UNREADABLE')
  const b = basis as Partial<AsOfBasis> & Record<string, unknown>
  if (b.available !== true) return no(typeof (b as { packReason?: unknown }).packReason === 'string' ? ((b as { packReason: PackReasonCode }).packReason) : 'SOURCE_UNREADABLE')
  // A basis for another date is never this date's: no rows are compared on it.
  if (b.asOf !== asOf) return no('SOURCE_UNREADABLE')
  if (b.currency !== LEDGER_CURRENCY) return no('CURRENCY_UNKNOWN')
  return { ok: true, basis: b as AsOfBasis & { available: true } }
}

function inventoryLeg(basis: AsOfBasis & { available: true }): Leg {
  if (basis.inventoryGlWithheld !== null || basis.inventoryGl === null) return { ok: false, reasons: ['GL_LEG_ABSENT'] }
  const byKind = new Map<string, { amountBase: unknown; provenance: unknown }>()
  if (!Array.isArray(basis.gl)) return { ok: false, reasons: ['SOURCE_UNREADABLE'] }
  for (const balance of basis.gl) {
    if (typeof balance !== 'object' || balance === null || byKind.has(balance.kind)) return { ok: false, reasons: ['SOURCE_UNREADABLE'] }
    byKind.set(balance.kind, balance)
  }
  const inventory = byKind.get('inventory')
  const allocated = byKind.get('allocated')
  if (!inventory || !allocated) return { ok: false, reasons: ['SOURCE_UNREADABLE'] }
  // Both legs of the GL sum must be balances Xero REPORTED, or a zero a complete Trial Balance proved by omitting the account. The
  // basis also withholds the evaluator's result when either is the unproven zero the pull synthesised; this does not rest on that alone.
  const real = (provenance: unknown) => provenance === 'trial-balance-row' || provenance === 'trial-balance-proven-absent'
  if (!real(inventory.provenance) || !real(allocated.provenance)) return { ok: false, reasons: ['GL_LEG_ABSENT'] }
  const inv = dec(inventory.amountBase)
  const alloc = dec(allocated.amountBase)
  const subledger = dec(basis.subledger?.valueBase)
  if (inv === null || alloc === null || subledger === null) return { ok: false, reasons: ['BAD_VALUE'] }
  const evaluator = basis.inventoryGl
  if (typeof evaluator !== 'object' || (evaluator.action !== 'balanced' && evaluator.action !== 'sweep' && evaluator.action !== 'flag')) return { ok: false, reasons: ['SOURCE_UNREADABLE'] }
  return { ok: true, key: INVENTORY_LEG_KEY, token: INVENTORY_LEG_TOKEN, ims: subledger.toFixed(6), vendor: inv.add(alloc).toFixed(6), action: evaluator.action }
}

function transitLeg(basis: AsOfBasis & { available: true }): Leg {
  const transit = basis.transit
  if (typeof transit !== 'object' || transit === null) return { ok: false, reasons: ['SOURCE_UNREADABLE'] }
  if (transit.available !== true) {
    // The leg's own reason decides the item's: an account the trial balance omitted is withheld; a sub-ledger that does not
    // cover the window is a missing recorded boundary; any other balance problem is an unreadable source.
    if (transit.reason === 'transit_absent_from_tb') return { ok: false, reasons: ['GL_LEG_ABSENT'] }
    if (transit.reason === 'transit_ledger_not_covering') return { ok: false, reasons: ['NO_POPULATION_RECORD'] }
    return { ok: false, reasons: ['SOURCE_UNREADABLE'] }
  }
  const ims = dec(transit.subledgerMovement)
  const vendor = dec(transit.glMovement)
  const evaluator = transit.reconciliation
  if (ims === null || vendor === null) return { ok: false, reasons: ['BAD_VALUE'] }
  if (typeof evaluator !== 'object' || evaluator === null || (evaluator.action !== 'balanced' && evaluator.action !== 'sweep' && evaluator.action !== 'flag')) return { ok: false, reasons: ['SOURCE_UNREADABLE'] }
  return { ok: true, key: TRANSIT_LEG_KEY, token: TRANSIT_LEG_TOKEN, ims: ims.toFixed(6), vendor: vendor.toFixed(6), action: evaluator.action }
}

/**
 * The pack's own comparison and the existing evaluator must call each ledger leg the same thing (equal within GBP 1, or a gap
 * beyond it). They are two implementations of one rule; if they ever disagree, nothing passes on either. A leg that is in
 * neither bucket (or in both) was not judged as a pair at all, which is also a disagreement.
 */
function legsAgree(result: CompareResult, legs: readonly OkLeg[]): boolean {
  if (result.status !== 'compared') return true
  for (const leg of legs) {
    const equal = result.buckets.bothEqual.some((entry) => entry.key === leg.token)
    const differ = result.buckets.bothDiffer.some((entry) => entry.key === leg.token)
    if (equal === differ) return false
    if (equal && leg.action === 'flag') return false
    if (differ && leg.action !== 'flag') return false
  }
  return true
}

function fromComparison(id: LedgerItemId, result: CompareResult): ItemInput {
  const verdict = outcomeOfComparison(result)
  const proof = verdict.outcome === 'pass' && result.status === 'compared' ? result.proof : null
  return { id, outcome: verdict.outcome, reasons: verdict.reasons, proof, sources: [...getPackItem(id).sources], entries: result.status === 'compared' ? result.buckets : undefined }
}

function runR6(basis: AsOfBasis, context: LedgerItemContext): ItemInput {
  const checked = availableBasis(basis, context.asOf)
  if (!checked.ok) return inconclusive('R6', ...checked.reasons)
  const leg = inventoryLeg(checked.basis)
  if (!leg.ok) return inconclusive('R6', ...leg.reasons)
  const side = (value: string): SideRow[] => [{ key: leg.key, value, currency: LEDGER_CURRENCY }]
  const result = compareItem('R6', { ims: side(leg.ims), vendor: side(leg.vendor), imsComplete: true, vendorComplete: true })
  if (!legsAgree(result, [leg])) return inconclusive('R6', 'SOURCE_UNREADABLE')
  return fromComparison('R6', result)
}

async function runR10(basis: AsOfBasis, context: LedgerItemContext): Promise<ItemInput> {
  if (context.phase !== 'P1' && context.phase !== 'P2') return inconclusive('R10', 'NO_RUNNER')
  const checked = availableBasis(basis, context.asOf)
  if (!checked.ok) return inconclusive('R10', ...checked.reasons)

  // Every leg is judged before anything is compared: one that cannot be read withholds the whole item, with all its reasons.
  const legs = [inventoryLeg(checked.basis), transitLeg(checked.basis)]
  const reasons = legs.flatMap((leg) => (leg.ok ? [] : leg.reasons))

  // (b) depends on whether IMS is due to post. At P1 it never is. At P2 the Xero switch says, and anything but a clear answer
  // withholds the item.
  const xero = context.phase === 'P2' ? readXeroSwitchState(context.producerEnv, context.now?.() ?? new Date()) : null
  if (xero?.state === 'unclear') return inconclusive('R10', ...reasons, xero.reason)
  const liveFrom = xero?.state === 'live' ? xero.liveFrom : null

  const readIms = context.ims
  if (readIms === undefined) return inconclusive('R10', ...reasons, 'SOURCE_UNREADABLE')
  const read = await readIms(liveFrom === null ? { sections: ['xeroPostings'] } : { sections: ['xeroPostings'], xeroLiveFrom: liveFrom, asOf: context.asOf })
  if (!read.ok) return inconclusive('R10', ...reasons, read.reason)
  const section = read.sections.xeroPostings
  if (section === undefined || !section.ok) return inconclusive('R10', ...reasons, section === undefined ? 'SOURCE_UNREADABLE' : section.reason)
  const { p0, rows } = section.value
  if (p0.state !== 'verified') return inconclusive('R10', ...reasons, 'NO_POPULATION_RECORD')
  const startedAt = Date.parse(p0.startedAt)
  if (Number.isNaN(startedAt)) return inconclusive('R10', ...reasons, 'NO_POPULATION_RECORD')
  // A live-from instant before the first load began would leave nothing for "no write before the switch" to be about.
  if (liveFrom !== null && !(Date.parse(liveFrom) >= startedAt)) return inconclusive('R10', ...reasons, 'NO_POPULATION_RECORD')
  if (reasons.length > 0) return inconclusive('R10', ...reasons)

  const okLegs = legs.filter((leg): leg is OkLeg => leg.ok)
  const ims: SideRow[] = okLegs.map((leg) => ({ key: leg.key, value: leg.ims, currency: LEDGER_CURRENCY }))
  const vendor: SideRow[] = okLegs.map((leg) => ({ key: leg.key, value: leg.vendor, currency: LEDGER_CURRENCY }))
  const population = new Set<string>(okLegs.map((leg) => canonicalKey(leg.key)))
  for (const row of rows) {
    const key: KeyPart[] = [{ kind: 'ims-id', raw: row.id }]
    // An id that is not a usable identity is never matched on a guess (canonicalKey would throw on it).
    if (!isKey(key)) return inconclusive('R10', 'BAD_KEY')
    // A row the claim does not allow (at P1 and while held: any write; once live: the offending rows the reader returns) is an
    // identity on the IMS side only. Its value is the count, 1.
    ims.push({ key, value: '1' })
    const at = Date.parse(row.at)
    // An instant that cannot be read is neither before nor after the load: unknown, so the item is inconclusive (never "in" by default).
    if (Number.isNaN(at)) return inconclusive('R10', 'NO_POPULATION_RECORD')
    // Once live the reader has already applied each rule's own bound to every row it returns.
    if (liveFrom !== null || at >= startedAt) population.add(canonicalKey(key))
  }
  const result = compareItem('R10', { ims, vendor, imsComplete: true, vendorComplete: true, population })
  if (!legsAgree(result, okLegs)) return inconclusive('R10', 'SOURCE_UNREADABLE')
  return fromComparison('R10', result)
}

/** R11: the Stock in Transit balance of D against the open-order transit schedule. See the header. */
async function runR11(basis: AsOfBasis, context: LedgerItemContext): Promise<ItemInput> {
  // PHASES: the catalogue is the authority; a phase the item does not apply in reads nothing at all.
  if (itemApplicability('R11', context.phase) !== 'applicable') return { id: 'R11', outcome: 'not-applicable', reasons: ['PHASE_NOT_APPLICABLE'] }
  const checked = availableBasis(basis, context.asOf)
  if (!checked.ok) return inconclusive('R11', ...checked.reasons)
  const b = checked.basis
  // The transit balance must be the transit account's own: a code another control account also uses is a balance that is not the transit ledger's.
  if (!Array.isArray(b.sharedCodeKinds) || b.sharedCodeKinds.includes('transit')) return inconclusive('R11', 'SOURCE_UNREADABLE')
  if (!Array.isArray(b.gl)) return inconclusive('R11', 'SOURCE_UNREADABLE')
  const transit = b.gl.filter((balance) => balance !== null && typeof balance === 'object' && balance.kind === 'transit')
  if (transit.length !== 1) return inconclusive('R11', 'SOURCE_UNREADABLE')
  const balance = transit[0]!
  // An account the trial balance omitted without the completeness proof is not a reported zero; a zero a complete trial balance proved is.
  if (balance.provenance !== 'trial-balance-row' && balance.provenance !== 'trial-balance-proven-absent') return inconclusive('R11', 'GL_LEG_ABSENT')
  const gl = dec(balance.amountBase)
  if (gl === null) return inconclusive('R11', 'BAD_VALUE')
  if (context.ims === undefined) return inconclusive('R11', 'SOURCE_UNREADABLE')
  const read = await context.ims({ sections: ['transitSchedule'], asOf: context.asOf })
  if (!read.ok) return inconclusive('R11', read.reason)
  const section = read.sections.transitSchedule
  if (section === undefined) return inconclusive('R11', 'SOURCE_UNREADABLE')
  if (!section.ok) return inconclusive('R11', section.reason)
  const schedule = buildTransitSchedule(section.value, context.asOf)
  if (!schedule.ok) return inconclusive('R11', schedule.reason)
  const scheduled = dec(schedule.value)
  if (scheduled === null) return inconclusive('R11', 'BAD_VALUE')
  const ims: SideRow[] = [{ key: TRANSIT_BALANCE_KEY, value: scheduled.toFixed(6), currency: LEDGER_CURRENCY }, ...schedule.residue.map((entry): SideRow => ({ key: entry.key, value: entry.value, currency: LEDGER_CURRENCY }))]
  const vendor: SideRow[] = [{ key: TRANSIT_BALANCE_KEY, value: gl.toFixed(6), currency: LEDGER_CURRENCY }]
  const evaluator = evaluateAccountGlReconciliation({ subledgerValue: scheduled.toNumber(), glBalance: gl.toNumber() })
  const result = compareItem('R11', { ims, vendor, imsComplete: true, vendorComplete: true, population: new Set([canonicalKey(TRANSIT_BALANCE_KEY)]) })
  const leg: OkLeg = { ok: true, key: TRANSIT_BALANCE_KEY, token: TRANSIT_BALANCE_TOKEN, ims: scheduled.toFixed(6), vendor: gl.toFixed(6), action: evaluator.action }
  if (!legsAgree(result, [leg])) return inconclusive('R11', 'SOURCE_UNREADABLE')
  return fromComparison('R11', result)
}

/** Run one ledger item on the settled basis. Never throws. */
export async function runLedgerItem(id: LedgerItemId, basis: AsOfBasis, context: LedgerItemContext): Promise<ItemInput> {
  try {
    return id === 'R6' ? runR6(basis, context) : id === 'R10' ? await runR10(basis, context) : await runR11(basis, context)
  } catch {
    return inconclusive(id, 'INTERNAL_ERROR')
  }
}
