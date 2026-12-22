/**
 * How many products a rolling stock count asks for. Client-safe: the Stock Counts page imports it, so no database and no node:* here.
 */
export const ROLLING_SIZE_KEY = 'stock_count_rolling_size'
export const DEFAULT_ROLLING_SIZE = 10
export const MIN_ROLLING_SIZE = 1
export const MAX_ROLLING_SIZE = 100

export function parseRollingSize(raw: unknown): { ok: true; value: number } | { ok: false; message: string } {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isInteger(n) || n < MIN_ROLLING_SIZE || n > MAX_ROLLING_SIZE) {
    return { ok: false, message: `Products per rolling count must be a whole number from ${MIN_ROLLING_SIZE} to ${MAX_ROLLING_SIZE}.` }
  }
  return { ok: true, value: n }
}

/** The stored setting; nothing stored, or a stored value that no longer parses, is the default. */
export function readRollingSizeValue(stored: string | null | undefined): number {
  const parsed = parseRollingSize(stored ?? '')
  return parsed.ok ? parsed.value : DEFAULT_ROLLING_SIZE
}
