'use server'

import { db } from '@/lib/db'
import { requirePermission } from '@/lib/auth/server'
import { findSkipWmsGoodsInTransferIds, SKIP_WMS_GOODS_IN_ASN_REFUSAL } from '@/lib/domain/wms/transfer-skip-goods-in'
import { findOtherConnectorBlockingAsnRows } from '@/lib/domain/wms/blocking-asn-rows'
import { resolveActiveWmsConnector } from '@/lib/connectors/wms/active-connector'
import { findWmsConnectorLabel, getWmsConnectorHooks } from '@/lib/connectors/wms/registry'
import { decorateWmsAsnState, unsupportedWmsAsnState, WMS_GENERIC_CONNECTOR_LABEL } from '@/lib/connectors/wms/asn-types'
import { ambiguousWmsConnectorReason } from '@/lib/connectors/wms/enabled-connector'
import type { WmsAsnActions } from '@/lib/connectors/wms/connector-hooks'
import type { WmsConnectorId } from '@/lib/connectors/wms/types'
import type {
  WmsPurchaseOrderAsnState,
  WmsTransferAsnState,
  WmsCreateAsnResult,
  WmsAsnRow,
  WmsTransferAsnStateCore,
} from '@/lib/connectors/wms/asn-types'

/**
 * Connector-agnostic ASN server-action facade. Core PO/transfer flows call these; the facade
 * resolves the ACTIVE WMS connector and dispatches to whatever ASN implementation that connector
 * registered. Adding a WMS connector means adding `hooks.asn` to its registry definition — not
 * editing this file, and not editing the PO/transfer views.
 *
 * PR #680 (WMS connector removal) round 2 (Codex HIGH 1) — WHY THIS IS NOT AN `id === 'mintsoft'` CHECK.
 * Every action here used to dispatch only when the active connector was literally `mintsoft`, and
 * fall through otherwise. The fall-through arms are not harmless defaults: a registered connector
 * that can perfectly well create an ASN — `createAsn` is REQUIRED by `WmsConnector`, so every
 * connector can — got the "unsupported" state on the reads and the flat lie "No WMS connector is
 * enabled." on the creates. The facade was a dispatcher with one arm, which is a switch that
 * compiles fine and makes the id meaningless.
 *
 * It now routes on CAPABILITY: does the active connector declare an ASN implementation? The two
 * "no" answers are kept DISTINCT, because they call for different things from the operator —
 * nothing is enabled (enable a WMS), versus this warehouse cannot do ASNs (receive by hand). The
 * second is NAMED, so nobody is told an anonymous system is unavailable.
 *
 * o3d-512h round 3 — GUARDS, not an allowlist wildcard. These five carried no gate of their own and
 * sat behind `'wms-asn.ts:*'` in tests/security/server-action-guard-coverage.test.ts, on a reason
 * that said in as many words that the no-connector arm returns unguarded. It is the accounting-sync
 * defect verbatim: `getActiveWmsConnectorId` is a plugin-state DATABASE READ, and on the arm where
 * no WMS connector is enabled the answer comes back from this module with no delegate anywhere on
 * the path. Every principal — including SUPPLIER — could POST these to learn whether the tenant
 * runs a WMS.
 *
 * Each takes ITS OWN delegate's gate, not one gate for the file: the two reads go to
 * requireMintsoftReadAccess (= 'sync'), the PO ASN create to 'purchasing.receive' and the transfer
 * ASN create to 'stock_control.transfer'. Copying a single permission across all five would have
 * locked WAREHOUSE out of an ASN it is entitled to create. The gate is taken BEFORE the resolve, on
 * every arm, so it does not matter which arm a caller lands on.
 */

/**
 * `ambiguous` carries the ids when MORE THAN ONE WMS connector is enabled (round 10, Codex HIGH 1).
 *
 * It is not folded into the `connector: null` case, because after this round that case is reached
 * by almost nothing else: `resolveActiveWmsConnector` falls back to the first registered connector
 * when NOTHING is enabled, so "nothing resolved" now means either a build with no registered
 * connector at all or — in practice — a contradictory selection. Answering both with "No WMS
 * connector is enabled." would print the one sentence that is certainly false in the state that
 * actually occurs.
 */
type ResolvedWmsAsn =
  | { connector: string; label: string | null; actions: WmsAsnActions; ambiguous: null }
  | { connector: string; label: string | null; actions: null; ambiguous: null }
  | { connector: null; label: null; actions: null; ambiguous: readonly string[] | null }

/**
 * The active connector, its display label, and its ASN implementation if it declares one.
 *
 * `findWmsConnectorLabel` (not `getDef`) so a link row written by a connector this build no longer
 * ships degrades to the generic label instead of throwing inside a read.
 */
async function resolveWmsAsn(): Promise<ResolvedWmsAsn> {
  const resolution = await resolveActiveWmsConnector()
  if (resolution.kind === 'ambiguous') {
    return { connector: null, label: null, actions: null, ambiguous: resolution.ids }
  }
  if (resolution.kind === 'none') return { connector: null, label: null, actions: null, ambiguous: null }
  const connector = resolution.id
  const label = findWmsConnectorLabel(connector)
  const asn = getWmsConnectorHooks(connector).asn
  if (!asn) return { connector, label, actions: null, ambiguous: null }
  return { connector, label, actions: await asn(), ambiguous: null }
}

/** The refusal for a connector that resolved but cannot do ASNs, versus nothing resolving at all. */
function asnUnavailable(resolved: ResolvedWmsAsn): WmsCreateAsnResult {
  // The contradiction gets its OWN sentence, and it names the remedy. "No WMS connector is
  // enabled." in front of an operator looking at two enabled switches is a refusal they cannot act
  // on (round 10, Codex HIGH 1).
  if (resolved.ambiguous) return { success: false, error: ambiguousWmsConnectorReason(resolved.ambiguous) }
  if (resolved.connector === null) return { success: false, error: 'No WMS connector is enabled.' }
  return {
    success: false,
    error: `${resolved.label ?? 'The active WMS connector'} does not support advance shipment notices.`,
  }
}

/** The ASN implementation a connector registered, active or not. Null for one this build does not ship or that has none. */
async function asnActionsOf(connector: string): Promise<WmsAsnActions | null> {
  if (findWmsConnectorLabel(connector) === null) return null
  const asn = getWmsConnectorHooks(connector as WmsConnectorId).asn
  return asn ? asn() : null
}

/**
 * The rows of OTHER connectors that can still block a source (see `findOtherConnectorBlockingAsnRows`), each read through its own
 * connector so it carries that connector's figures and its retire offer, and labelled with it. After a warehouse system has been
 * replaced, the old one's stuck reservations are reachable only through here.
 */
async function otherConnectorAsnRows(
  sourceType: 'PURCHASE_ORDER' | 'STOCK_TRANSFER',
  sourceIds: readonly string[],
  activeConnector: string | null,
): Promise<Map<string, WmsAsnRow[]>> {
  const bySource = new Map<string, WmsAsnRow[]>()
  const blocking = await findOtherConnectorBlockingAsnRows(db, { sourceType, sourceIds, activeConnector })
  for (const connector of new Set(blocking.map((row) => row.connector))) {
    const actions = await asnActionsOf(connector)
    if (!actions) continue
    const mine = blocking.filter((row) => row.connector === connector)
    const wanted = new Set(mine.map((row) => row.id))
    const ids = [...new Set(mine.map((row) => row.sourceId))]
    const states: Record<string, WmsTransferAsnStateCore> = sourceType === 'PURCHASE_ORDER'
      ? Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await actions.getPurchaseOrderAsnState(id)] as const)))
      : await actions.getTransferAsnStates(ids)
    const connectorLabel = findWmsConnectorLabel(connector) ?? WMS_GENERIC_CONNECTOR_LABEL
    for (const id of ids) {
      const rows = (states[id]?.existingAsns ?? []).filter((row) => wanted.has(row.id)).map((row) => ({ ...row, connectorLabel }))
      bySource.set(id, [...(bySource.get(id) ?? []), ...rows])
    }
  }
  return bySource
}

function withOtherConnectorRows<T extends { existingAsns: WmsAsnRow[] }>(state: T, rows: WmsAsnRow[] | undefined): T {
  return rows?.length ? { ...state, existingAsns: [...state.existingAsns, ...rows] } : state
}

export async function getWmsPurchaseOrderAsnState(poId: string): Promise<WmsPurchaseOrderAsnState> {
  // mintsoft-sync.ts:getMintsoftPurchaseOrderAsnState → requireMintsoftReadAccess() → requirePermission('sync')
  // DECISION: the ASN state on a purchase order is Sync-role only. Warehouse holds purchasing.receive (enough to create an ASN through the action
  // below) but not `sync`, so on the PO page it sees no ASN controls (the page does not call this read for it); it books goods in through the
  // normal receive flow instead. Documented in help-docs/purchasing.md.
  await requirePermission('sync')
  const resolved = await resolveWmsAsn()
  const others = await otherConnectorAsnRows('PURCHASE_ORDER', [poId], resolved.connector)
  const state = resolved.actions
    ? decorateWmsAsnState(await resolved.actions.getPurchaseOrderAsnState(poId), resolved.label)
    : unsupportedWmsAsnState(resolved.label)
  return withOtherConnectorRows(state, others.get(poId))
}

export async function getWmsTransferAsnStates(
  transferIds: string[],
): Promise<Record<string, WmsTransferAsnState>> {
  // mintsoft-sync.ts:getMintsoftTransferAsnStates → requireMintsoftReadAccess() → requirePermission('sync')
  await requirePermission('sync')
  const resolved = await resolveWmsAsn()
  const others = await otherConnectorAsnRows('STOCK_TRANSFER', transferIds, resolved.connector)
  const states = resolved.actions ? await resolved.actions.getTransferAsnStates(transferIds) : {}
  // A transfer booked without a goods-in notice offers no ASN, whatever the connector says (the create below refuses it too).
  const skipGoodsIn = await findSkipWmsGoodsInTransferIds(db, Object.keys(states))
  const result = Object.fromEntries(
    Object.entries(states).map(([id, state]) => [
      id,
      decorateWmsAsnState(
        skipGoodsIn.has(id) && state.existingAsns.length === 0
          ? { ...state, canCreate: false, blockedReason: SKIP_WMS_GOODS_IN_ASN_REFUSAL }
          : state,
        resolved.label,
      ),
    ]),
  )
  for (const [id, rows] of others) {
    result[id] = withOtherConnectorRows(result[id] ?? unsupportedWmsAsnState(resolved.label), rows)
  }
  return result
}

export async function createWmsPurchaseOrderAsn(
  poId: unknown,
  input: unknown,
): Promise<WmsCreateAsnResult> {
  // mintsoft-sync.ts:createMintsoftPurchaseOrderAsn → requirePermission('purchasing.receive')
  await requirePermission('purchasing.receive')
  const resolved = await resolveWmsAsn()
  if (!resolved.actions) return asnUnavailable(resolved)
  return resolved.actions.createPurchaseOrderAsn(poId, input)
}

export async function createWmsTransferAsn(
  transferId: unknown,
  input: unknown,
): Promise<WmsCreateAsnResult> {
  // mintsoft-sync.ts:createMintsoftTransferAsn → requirePermission('stock_control.transfer')
  await requirePermission('stock_control.transfer')
  // A transfer booked without a goods-in notice never raises an ASN, for any connector.
  const transferKey = typeof transferId === 'string' ? transferId : transferId == null ? '' : String(transferId)
  if (transferKey && (await findSkipWmsGoodsInTransferIds(db, [transferKey])).has(transferKey)) {
    return { success: false, error: SKIP_WMS_GOODS_IN_ASN_REFUSAL }
  }
  const resolved = await resolveWmsAsn()
  if (!resolved.actions) return asnUnavailable(resolved)
  return resolved.actions.createTransferAsn(transferId, input)
}

/**
 * o3d-hl8l: re-check an ASN's booked-in state directly with the warehouse.
 *
 * The recovery path behind the webhook's maintenance-mode 503 (and behind the watchdog's
 * overdue-ASN alert): a callback that was refused, never sent or lost leaves no receipt-event row,
 * so nothing that replays existing rows can reach it. This reconstructs the trigger; the warehouse
 * remains the authority for the quantities.
 */
export async function recheckWmsAsnBookedIn(
  externalAsnId: unknown,
): Promise<{ success: boolean; error?: string; message?: string }> {
  // o3d-512h round 3, applied to an export that arrived after it (o3d-m3gy). This dispatcher landed on
  // `development` while `wms-asn.ts:*` still carried a blanket allowlist entry, and that entry was
  // deleted here for the reason the note in tests/security/server-action-guard-coverage.test.ts gives:
  // the no-connector arm returns WITHOUT ever reaching the delegate whose guard it claims to inherit,
  // so on exactly the path an unauthorized caller takes there was no guard at all — and reaching that
  // arm already means `getActiveWmsConnectorId` ran, i.e. the refused caller got a database read and
  // an oracle for which WMS this tenant uses.
  //
  // The gate is the DELEGATE'S OWN, not a convenient one:
  // mintsoft-sync.ts:recheckMintsoftAsnBookedIn → requirePermission('purchasing.receive').
  await requirePermission('purchasing.receive')
  const resolved = await resolveWmsAsn()
  if (!resolved.actions) return asnUnavailable(resolved)
  return resolved.actions.recheckAsnBookedIn(externalAsnId)
}

/**
 * o3d-hqvrp.117: close a short-delivered purchase-order ASN, releasing the undelivered remainder for manual
 * receipt or a new ASN. The gate is the delegate's own (mintsoft-sync.ts:closeMintsoftAsnShort ->
 * requirePermission('purchasing.receive')), repeated here for the reason the recheck above gives.
 */
export async function closeWmsAsnShort(
  externalAsnId: unknown,
  reason: unknown,
  options?: { warehouseAsnGone?: unknown },
): Promise<{ success: boolean; error?: string; message?: string; warehouseAsnGone?: boolean }> {
  await requirePermission('purchasing.receive')
  const resolved = await resolveWmsAsn()
  if (!resolved.actions) return asnUnavailable(resolved)
  if (!resolved.actions.closeAsnShort) return { success: false, error: 'This warehouse connector does not support closing an ASN short.' }
  return resolved.actions.closeAsnShort(externalAsnId, reason, options)
}

/**
 * Retire an ASN reservation no create can reconcile. Routed by the connector that OWNS the row, not the active one: the usual reason
 * it cannot be reconciled is that its warehouse system has been replaced. The gate is the delegate's own (mintsoft-sync.ts:
 * retireMintsoft{PurchaseOrder,Transfer}AsnReservation), repeated here for the reason the recheck above gives.
 */
export async function retireWmsAsnReservation(
  asnMapId: unknown,
  reason: unknown,
  options?: { confirmNotInWarehouse?: unknown },
): Promise<{ success: boolean; error?: string; message?: string; needsConfirmation?: boolean }> {
  await requirePermission('purchasing.receive')
  return retireAsnReservationOf('PURCHASE_ORDER', asnMapId, reason, options)
}

export async function retireWmsTransferAsnReservation(
  asnMapId: unknown,
  reason: unknown,
  options?: { confirmNotInWarehouse?: unknown },
): Promise<{ success: boolean; error?: string; message?: string; needsConfirmation?: boolean }> {
  await requirePermission('stock_control.transfer')
  return retireAsnReservationOf('STOCK_TRANSFER', asnMapId, reason, options)
}

async function retireAsnReservationOf(
  sourceType: 'PURCHASE_ORDER' | 'STOCK_TRANSFER',
  asnMapId: unknown,
  reason: unknown,
  options?: { confirmNotInWarehouse?: unknown },
) {
  const row = typeof asnMapId === 'string' && asnMapId
    ? await db.wmsAsnMap.findFirst({ where: { id: asnMapId, sourceType }, select: { connector: true } })
    : null
  if (!row) return { success: false, error: 'There is no unconfirmed ASN reservation to retire here. Reload the page.' }
  const actions = await asnActionsOf(row.connector)
  if (!actions?.retireAsnReservation) return { success: false, error: 'This warehouse connector does not support retiring an ASN reservation.' }
  return actions.retireAsnReservation(sourceType, asnMapId, reason, options)
}

/**
 * Mark / un-mark a remote ASN as warehouse-made (not created by IMS) so it stops blocking ASN creation for ONE order. The delegate
 * (mintsoft-sync.ts: mark/unmark…AsnForeign) takes the gate of the ASN create it unblocks, repeated here for the reason the recheck
 * above gives: a dispatcher is an endpoint in its own right.
 */
export async function markWmsPurchaseOrderAsnForeign(poId: unknown, externalAsnId: unknown, reason: unknown) {
  await requirePermission('purchasing.receive')
  const resolved = await resolveWmsAsn()
  if (!resolved.actions) return asnUnavailable(resolved)
  if (!resolved.actions.markForeignAsn) return { success: false, error: 'This warehouse connector does not support marking an ASN as warehouse-made.' }
  return resolved.actions.markForeignAsn('PURCHASE_ORDER', poId, externalAsnId, reason)
}

export async function unmarkWmsPurchaseOrderAsnForeign(poId: unknown, externalAsnId: unknown) {
  await requirePermission('purchasing.receive')
  const resolved = await resolveWmsAsn()
  if (!resolved.actions) return asnUnavailable(resolved)
  if (!resolved.actions.unmarkForeignAsn) return { success: false, error: 'This warehouse connector does not support marking an ASN as warehouse-made.' }
  return resolved.actions.unmarkForeignAsn('PURCHASE_ORDER', poId, externalAsnId)
}

export async function markWmsTransferAsnForeign(transferId: unknown, externalAsnId: unknown, reason: unknown) {
  await requirePermission('stock_control.transfer')
  const resolved = await resolveWmsAsn()
  if (!resolved.actions) return asnUnavailable(resolved)
  if (!resolved.actions.markForeignAsn) return { success: false, error: 'This warehouse connector does not support marking an ASN as warehouse-made.' }
  return resolved.actions.markForeignAsn('STOCK_TRANSFER', transferId, externalAsnId, reason)
}

export async function unmarkWmsTransferAsnForeign(transferId: unknown, externalAsnId: unknown) {
  await requirePermission('stock_control.transfer')
  const resolved = await resolveWmsAsn()
  if (!resolved.actions) return asnUnavailable(resolved)
  if (!resolved.actions.unmarkForeignAsn) return { success: false, error: 'This warehouse connector does not support marking an ASN as warehouse-made.' }
  return resolved.actions.unmarkForeignAsn('STOCK_TRANSFER', transferId, externalAsnId)
}
