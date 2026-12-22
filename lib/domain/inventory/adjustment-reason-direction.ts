/**
 * Which way an adjustment reason may move stock. Scrap lists (the scanner and the Goods in page) offer, and accept, only reasons
 * that can reduce stock. No server imports: the settings table (a client component) reads the labels.
 */
export const ADJUSTMENT_REASON_DIRECTIONS = ['REDUCES', 'ADDS', 'BOTH'] as const

export type AdjustmentReasonDirection = (typeof ADJUSTMENT_REASON_DIRECTIONS)[number]

export const ADJUSTMENT_REASON_DIRECTION_LABELS: Record<AdjustmentReasonDirection, string> = {
  REDUCES: 'Reduces stock',
  ADDS: 'Adds stock',
  BOTH: 'Both',
}

export function canReduceStock(direction: AdjustmentReasonDirection): boolean {
  return direction !== 'ADDS'
}

export function canAddStock(direction: AdjustmentReasonDirection): boolean {
  return direction !== 'REDUCES'
}

/** The reasons a write-off list offers. */
export const SCRAP_REASON_WHERE = { active: true, direction: { in: ADJUSTMENT_REASON_DIRECTIONS.filter(canReduceStock) } }

export const ADDS_ONLY_SCRAP_REFUSAL = 'That adjustment reason only adds stock. Choose a reason that reduces stock.'
export const REDUCES_ONLY_ADD_REFUSAL = 'That adjustment reason only reduces stock. Choose a reason that adds stock.'
export const INACTIVE_REASON_REFUSAL = 'Choose an active adjustment reason.'
