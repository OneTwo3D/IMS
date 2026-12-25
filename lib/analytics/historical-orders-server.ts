import { openWcCompletionRefusalWhere } from '@/lib/domain/sales/wc-sync-row-families'

type RefusalReader = { findMany: (args: { where: ReturnType<typeof openWcCompletionRefusalWhere>; select: { entityId: true } }) => Promise<Array<{ entityId: string | null }>> }

/**
 * The orders whose outside-IMS despatch is OWED or REFUSED: the persisted open completion-refusal rows the owed-despatch retry keeps
 * (see outside-ims-despatch.ts). Open rows are never deleted by age, so this is reliable evidence that a marked order with no
 * shipment yet was completed AFTER the opening stock count and is not historical. Rows are few and short-lived (a retry window
 * of days), so the set is read whole.
 */
export async function loadOwedDespatchOrderIds(): Promise<Set<string>> {
  // Imported lazily: the module is read by report producers that other code (and tests) load before the database module is ready.
  const { db } = await import('@/lib/db')
  return owedDespatchOrderIdsFrom((db as unknown as { shoppingSyncLog?: RefusalReader }).shoppingSyncLog)
}

/** As above over a given reader (a report's injected client); no reader means no owed despatches are known. */
export async function owedDespatchOrderIdsFrom(reader: unknown): Promise<Set<string>> {
  const source = reader as RefusalReader | null | undefined
  if (!source || typeof source.findMany !== 'function') return new Set()
  const rows = await source.findMany({ where: openWcCompletionRefusalWhere(), select: { entityId: true } })
  return new Set(rows.map((row) => row.entityId).filter((id): id is string => typeof id === 'string' && id.length > 0))
}
