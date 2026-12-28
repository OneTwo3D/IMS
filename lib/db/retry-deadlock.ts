/**
 * ONE MORE TRY OF A WHOLE TRANSACTION that PostgreSQL ended to break a deadlock (or a write conflict). Only for a transaction with nothing outside it before it commits: the work runs again from
 * the start. Prisma reports the failure as P2034 from its own calls, and with the SQLSTATE under `meta` from a raw query.
 */
export function isDeadlock(error: unknown): boolean {
  const seen = new Set<unknown>()
  for (let current: unknown = error; current && typeof current === 'object' && !seen.has(current); current = (current as { cause?: unknown }).cause) {
    seen.add(current)
    const record = current as { code?: unknown; originalCode?: unknown; kind?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown; kind?: unknown } } } }
    const adapter = record.meta?.driverAdapterError?.cause
    if ([record.code, record.originalCode, record.meta?.code, adapter?.originalCode].some((code) => code === 'P2034' || code === '40P01')) return true
    if (record.kind === 'TransactionWriteConflict' || adapter?.kind === 'TransactionWriteConflict') return true
  }
  return false
}

export async function retryOnceOnDeadlock<T>(transaction: () => Promise<T>): Promise<T> {
  try {
    return await transaction()
  } catch (error) {
    if (!isDeadlock(error)) throw error
    return transaction()
  }
}
