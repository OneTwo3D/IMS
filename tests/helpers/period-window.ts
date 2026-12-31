/** The date window a report asked for, found wherever it sits in the emitted where-clause. */
type Window = { gte: Date; lt: Date }

function find(where: unknown, key: string): Window | undefined {
  if (!where || typeof where !== 'object') return undefined
  for (const [name, value] of Object.entries(where)) {
    if (name === key && value && typeof value === 'object' && 'gte' in value) return value as Window
    const nested = find(value, key)
    if (nested) return nested
  }
  return undefined
}

export function orderWindow(where: unknown): Window {
  const window = find(where, 'externalCreatedAt')
  if (!window) throw new Error('the query carries no order date window')
  return window
}

export function refundWindow(where: unknown): Window {
  const window = find(where, 'shopRefundedAt')
  if (!window) throw new Error('the query carries no refund date window')
  return window
}
