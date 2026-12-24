import type { Prisma } from '@/app/generated/prisma/client'
import { parseCostLayerSnapshot } from '@/lib/cost-layer-snapshots'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { addMoney, multiplyMoney, toDecimal, type Decimal } from '@/lib/domain/math/decimal'

/**
 * A RETURN HELD IN TRANSIT WHOSE COGS NOTHING WILL CREDIT, SAID WHEN THE BATCH BOOKS IT.
 *
 * A refund made while the order had no invoice books no early credit (nothing would ever have debited COGS). If an invoice
 * is raised afterwards, Group B journals the shipment's full cost, its own return credit leaves in-transit refunds to the
 * refund, and no later step credits them. So the batch says what to journal: one warning per order, written with the
 * journal that creates the difference. Nothing here posts, and nothing IMS posts later can repeat the correction: with no
 * transit debit recorded on the return document, an arrival and a write-off journal nothing.
 */
export const UNCREDITED_IN_TRANSIT_RETURN_ACTION = 'daily_batch_in_transit_return_cogs_not_credited'

export type UncreditedReturnAccounts = { cogs: string; inventory: string; transit: string; warranty: string }

type Claim = { shipmentId?: string; qty?: number }
type Share = { shipmentId?: string; valueBase?: string; warrantyValueBase?: string }

export async function warnUncreditedInTransitReturns(
  tx: Prisma.TransactionClient,
  input: { journaled: ReadonlyArray<{ id: string; orderId: string }>; accounts: UncreditedReturnAccounts },
): Promise<void> {
  if (input.journaled.length === 0) return
  const journaledIds = new Set(input.journaled.map((shipment) => shipment.id))
  const refunds = (await tx.salesOrderRefund.findMany({
    where: { orderId: { in: [...new Set(input.journaled.map((shipment) => shipment.orderId))] }, returnInTransit: true, deletedAt: null, chargeback: false, returnWarehouseId: { not: null } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true, orderId: true, creditNoteNumber: true, returnInTransit: true, accountingRetryRequired: true, reversalStagingState: true,
      returnCostSplit: true, returnShipmentQty: true, lines: { select: { costLayerSnapshot: true } },
    },
  })).filter((refund) => refund.returnInTransit
    // An unstaged refund still waiting for its accounting is credited by its retry, which reads the journaled shipment.
    && !(refund.accountingRetryRequired && refund.reversalStagingState !== 'STAGED'))
  if (refunds.length === 0) return

  const shipments = await tx.shipment.findMany({
    where: { orderId: { in: [...new Set(refunds.map((refund) => refund.orderId))] }, status: 'SHIPPED' },
    select: { id: true, orderId: true, shipmentJournalDate: true, lines: { select: { id: true } } },
  })
  const messages = new Map<string, Array<{ refundId: string; amount: string | null; text: string }>>()
  for (const refund of refunds) {
    const claims = (Array.isArray(refund.returnShipmentQty) ? refund.returnShipmentQty : []) as Claim[]
    const shares = (Array.isArray(refund.returnCostSplit) ? refund.returnCostSplit : []) as Share[]
    const entries = (refund.lines ?? []).flatMap((line) => parseCostLayerSnapshot(line.costLayerSnapshot)).filter((entry) => entry.source === 'shipment')
    let amount: Decimal | null = toDecimal(0)
    let warranty = toDecimal(0)
    let journaledNow = false
    let stillToJournal = false
    for (const shipment of shipments) {
      // Shipments journaled in an earlier run are left out: their credit was staged, or an earlier warning named them.
      if (shipment.orderId !== refund.orderId || !(journaledIds.has(shipment.id) || shipment.shipmentJournalDate == null)) continue
      const share = shares.find((candidate) => candidate.shipmentId === shipment.id)
      const claimed = claims.filter((claim) => claim.shipmentId === shipment.id).reduce((sum, claim) => sum + Number(claim.qty ?? 0), 0)
      if (!share && claimed <= 0) continue
      const lineIds = new Set((shipment.lines ?? []).map((line) => line.id))
      const credited = entries.filter((entry) => entry.shipmentLineId && lineIds.has(entry.shipmentLineId))
      const creditedQty = credited.reduce((sum, entry) => sum + Number(entry.qty), 0)
      if (claimed > 0 ? claimed - creditedQty <= 0.000001 : creditedQty > 0) continue
      const creditedValue = credited.reduce((sum, entry) => addMoney(sum, multiplyMoney(entry.qty, entry.unitCostBase)), toDecimal(0))
      amount = share?.valueBase && amount ? addMoney(amount, toDecimal(share.valueBase).sub(creditedValue)) : null
      if (share?.warrantyValueBase && creditedQty === 0) warranty = addMoney(warranty, toDecimal(share.warrantyValueBase))
      if (journaledIds.has(shipment.id)) journaledNow = true
      else stillToJournal = true
    }
    if (!journaledNow || amount?.lte(0.005)) continue

    const document = await tx.returnExpectation.findUnique({
      where: { refundId: refund.id },
      select: { transitJournalKey: true, lines: { select: { qty: true, qtyReceived: true, qtyWrittenOff: true } } },
    })
    const account = (name: string, code: string) => (code ? `${name} (${code})` : name)
    const cogs = account('COGS', input.accounts.cogs)
    const transit = account('Stock in Transit', input.accounts.transit)
    const inventory = account('Inventory', input.accounts.inventory)
    const money = amount ? amount.toFixed(2) : 'the cost of the returned units (IMS cannot establish it: check the return)'
    const total = (field: 'qty' | 'qtyReceived' | 'qtyWrittenOff') => (document?.lines ?? []).reduce((sum, line) => sum + Number(line[field]), 0)
    const expected = total('qty')
    const arrived = total('qtyReceived')
    const writtenOff = total('qtyWrittenOff')
    let what: string
    if (document && !document.transitJournalKey && expected > 0 && arrived === 0 && writtenOff === 0) {
      what = `The parcel is outstanding: journal DR ${transit} / CR ${cogs} for ${money}. IMS posts nothing when it arrives or is written off, because no transit debit is recorded for it, so on arrival journal DR ${inventory} / CR ${transit} for the same amount, and if it is written off reverse the first journal.`
    } else if (document && !document.transitJournalKey && expected > 0 && arrived >= expected) {
      what = `The parcel has arrived and IMS booked the stock without a journal: journal DR ${inventory} / CR ${cogs} for ${money}.`
    } else if (document && expected > 0 && writtenOff >= expected) {
      what = `The units were written off, so their cost belongs in ${cogs}: journal nothing.`
    } else {
      what = `${money} was not taken out of ${cogs}, and IMS cannot split it reliably. Check the return, then journal CR ${cogs} against DR ${transit} for units still outstanding and DR ${inventory} for units that arrived, with nothing for units written off.`
        + (document?.transitJournalKey ? ' The refund recorded a transit debit for other units and arrivals post against it, so check what Stock in Transit still holds for this return first.' : '')
    }
    const list = messages.get(refund.orderId) ?? []
    list.push({
      refundId: refund.id,
      amount: amount ? amount.toFixed(2) : null,
      text: `Refund ${refund.creditNoteNumber ?? refund.id}: ${what}`
        + (warranty.gt(0) ? ` Of that, ${warranty.toFixed(2)} is warranty replacement cost: credit ${account('the warranty cost account', input.accounts.warranty)} for it instead.` : '')
        + (stillToJournal ? ' The amount includes shipments the batch has still to journal: journal it once it has.' : ''),
    })
    messages.set(refund.orderId, list)
  }

  for (const [orderId, list] of messages) {
    if (await tx.activityLog.count({ where: { entityId: orderId, action: UNCREDITED_IN_TRANSIT_RETURN_ACTION } }) > 0) continue
    const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { orderNumber: true } })
    const earlier = await tx.activityLog.count({ where: { entityId: orderId, action: 'refund_in_transit_cogs_not_reversed' } })
    await tx.activityLog.create({
      data: {
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: UNCREDITED_IN_TRANSIT_RETURN_ACTION,
        tag: 'accounting',
        level: 'WARNING',
        description: withLedgerCheck(
          `Order ${order?.orderNumber ?? orderId.slice(0, 8)}: the daily batch booked the cost of goods that were returned and are held in transit. IMS does not post the correction: journal it by hand as follows. ${list.map((entry) => entry.text).join(' ')}`
          + (earlier > 0 ? ' The refund\'s earlier warning asked for this same correction: make it once.' : '')
          + ' A journal posted outside IMS has no IMS sub-ledger row, so the COGS and Stock in Transit reconciliations will show it as a difference.',
        ),
        metadata: { orderId, refunds: list.map(({ refundId, amount }) => ({ refundId, amount })) },
      },
    })
  }
}
