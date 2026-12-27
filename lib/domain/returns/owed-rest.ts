/**
 * THE SECOND REQUESTS OF A CASE STILL TO BE MADE ("the rest follows"), from the case's timeline. An intention is settled once its
 * request was made, also if that request was later withdrawn, or once a person dropped it. Import-free and pure: the stage reads it.
 */
export const REST_OWED_EVENT = 'shop_payment_rest'
export const REST_DROPPED_EVENT = 'shop_refund_rest_dropped'
/** The codes `owedRests` needs. */
export const REST_EVENT_CODES: readonly string[] = [REST_OWED_EVENT, REST_DROPPED_EVENT, 'refund_requested']

export const restKey = (wcRefundId: number): string => `rest:${wcRefundId}`

type RestEvent = { code: string; data: unknown }

export function owedRests<Intent extends { wcRefundId: number }>(events: ReadonlyArray<RestEvent>): Intent[] {
  const made = new Set(events.filter((event) => event.code === 'refund_requested').map((event) => (event.data as { key?: string } | null)?.key))
  const dropped = new Set(events.filter((event) => event.code === REST_DROPPED_EVENT).map((event) => (event.data as { wcRefundId?: number } | null)?.wcRefundId))
  return events.filter((event) => event.code === REST_OWED_EVENT).map((event) => event.data as Intent)
    .filter((intent) => !made.has(restKey(intent.wcRefundId)) && !dropped.has(intent.wcRefundId))
}
