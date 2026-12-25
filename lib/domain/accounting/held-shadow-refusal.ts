import type { AccountingPostingKey } from '@/lib/accounting/posting-key'
import { heldShadowRemedy } from '@/lib/domain/accounting/prior-posting-evidence'
import { heldShadowRefusalKind } from '@/lib/domain/accounting/posting-refusal-kinds'
import { recordAccountingPostingRefusal, type PostingRefusalClient, type RefusalRecordOutcome } from '@/lib/domain/accounting/posting-refusal-inbox'

/** The refusal reason a posting refused over a shadow carries in the exception inbox. */
export const HELD_SHADOW_REFUSAL_REASON = 'held_shadow_prior_attempt'

/**
 * THE EXCEPTION-INBOX ENTRY FOR A POSTING REFUSED BECAUSE A SHADOW OCCUPIES IT.
 *
 * The refusal tells the operator to check the accounting system, post the document by hand if it is missing, and mark the posting handled; that
 * needs a row to mark. Written on EVERY path that refuses over a shadow (the facade enqueue, the Xero queue, the durable-record refusal, a follow-up),
 * not only when the caller asked for an outstanding refusal. One row per posting key (type, reference, scope): a repeat of the same refusal finds
 * the row and does not add another. Reports a write that failed and does not rethrow it (recordAccountingPostingRefusal), so it never turns a
 * refusal into a throw.
 */
export async function recordHeldShadowRefusal(
  client: PostingRefusalClient,
  posting: AccountingPostingKey,
  shadowRef: string,
  options?: Parameters<typeof recordAccountingPostingRefusal>[3],
): Promise<RefusalRecordOutcome> {
  return recordAccountingPostingRefusal(client, posting, {
    kind: heldShadowRefusalKind(posting.type, posting.referenceType),
    chartConnector: 'xero',
    activeConnector: 'xero',
    reason: HELD_SHADOW_REFUSAL_REASON,
    committed: 'the change that raised this posting is committed in IMS',
    remedy: heldShadowRemedy(shadowRef),
    detail: { syncLogId: shadowRef },
  }, options)
}
