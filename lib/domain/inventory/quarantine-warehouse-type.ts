/**
 * The quarantine warehouse type, in a module with no server imports so client components and pure helpers can use it. The server-side
 * quarantine rules (quarantine-warehouse.ts) re-export both names.
 */
export const QUARANTINE_WAREHOUSE_TYPE = 'QUARANTINE' as const

export function isQuarantineWarehouseType(type: string | null | undefined): boolean {
  return type === QUARANTINE_WAREHOUSE_TYPE
}
