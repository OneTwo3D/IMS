/**
 * Qoblex location name -> IMS warehouse code, the same mapping the first load and the reconciliation pack use (`1 MIL1` ... `5 RXT2`). Names are trimmed (the
 * API returns "4 Quarantaine Cambridge " with a trailing space). The billing location "Cambridge" holds no stock and is not here.
 */
export const QOBLEX_LOCATION_TO_WAREHOUSE_CODE: ReadonlyArray<readonly [name: string, code: string]> = [
  ['1 MIL1', 'MIL1'],
  ['2 Cambridge Warehouse', 'CBG'],
  ['3 Restock', 'RES'],
  ['4 Quarantaine Cambridge', 'QAR'],
  ['5 RXT2', 'RXT2'],
]
const BY_NAME = new Map(QOBLEX_LOCATION_TO_WAREHOUSE_CODE.map(([name, code]) => [name.toLowerCase(), code]))

export function warehouseCodeForLocation(name: string | null | undefined): string | null {
  return BY_NAME.get((name ?? '').replace(/[\s ]+/g, ' ').trim().toLowerCase()) ?? null
}
