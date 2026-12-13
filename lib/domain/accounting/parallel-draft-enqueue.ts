import { isParallelDraftInvoiceEnabledForEnqueue, readParallelDraftPrefix } from '@/lib/domain/accounting/parallel-draft-invoice-settings'
import { buildParallelDraftPayload, parallelDraftIdempotencyKey } from '@/lib/domain/accounting/parallel-draft-invoice'
import { parallelDraftSalesInvoiceExempt, xeroProducerSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'

/**
 * THE PARALLEL-PHASE DRAFT OF A SALES INVOICE, OR NULL (lib/domain/accounting/parallel-draft-invoice.ts). Called by both Xero enqueue paths (the facade queue and the
 * in-transaction enqueue) after their own "is this type posting at all" verdict, so a switched-off type or sync still queues nothing.
 *
 * Non-null only when ALL hold: the admin switch is ON; the producer seam would otherwise SHADOW this very posting (Xeroom owns the operation; when the seam would
 * send, or the hold is not enforced, IMS posts as it always did and this changes nothing); the payload names a number to prefix; and the seam would let the
 * resulting draft through (the destination grant is in force). Anything else is null and the posting is exactly what it was. Reads settings through the pool,
 * never through the caller's transaction.
 */
export async function buildParallelDraftEnqueue(params: { payload: Record<string, unknown>; idempotencyKey?: string }): Promise<{ payload: Record<string, unknown>; idempotencyKey: string | undefined } | null> {
  // A switch that cannot be read is OFF: nothing is changed about the posting. Asked through the short-lived memo, so the OFF state costs no settings read per enqueue.
  try { if (!(await isParallelDraftInvoiceEnabledForEnqueue())) return null } catch { return null }
  if (xeroProducerSeamVerdict({ connector: 'xero', type: 'SALES_INVOICE', payload: params.payload }).kind !== 'shadow') return null
  const payload = buildParallelDraftPayload(params.payload, await readParallelDraftPrefix().catch(() => 'IMS-'))
  if (!payload) return null
  if (!parallelDraftSalesInvoiceExempt({ type: 'SALES_INVOICE', payload, parallelDraftSwitchOn: true })) return null
  return { payload, idempotencyKey: parallelDraftIdempotencyKey(params.idempotencyKey) }
}
