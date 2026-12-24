import { allocateBackordersForProducts } from '@/lib/fulfillment/backorder-allocator'
import { enqueueStockSync } from '@/lib/shopping'

/**
 * The work that follows a committed partial transfer receipt. Never throws, and books nothing of the receipt itself.
 *
 * Also run when a scanner receipt is repeated, because the first attempt may have stopped between its commit and here: each step
 * reads current stock under its own locks and does nothing when there is nothing left to do.
 */
export async function runTransferReceiptFollowUps(receipt: { transferId: string; reference: string; productIds: string[] }): Promise<void> {
  const { transferId, reference, productIds } = receipt
  try {
    await allocateBackordersForProducts(productIds, {
      source: 'transfer_receive',
      referenceId: transferId,
      referenceLabel: `transfer partial receive ${reference}`,
    })
  } catch (allocError) {
    console.error(allocError)
  }
  try {
    await enqueueStockSync(productIds, 'IMS_CHANGE')
  } catch (syncError) {
    console.error(syncError)
  }
}
