import { hasPermission, type Permission } from '@/lib/permissions'

/**
 * The notification types the scanner app can switch on. The IMS owns the list, the names and the order: the app shows what
 * GET /api/mobile/v1/push sends, so a new type needs no new app.
 */
export const PUSH_TYPES = [
  { id: 'NEW_ORDER', name: 'New sales order', hint: 'An order is ready to be worked on.', permission: 'sales' },
  { id: 'OPEN_ACTION', name: 'Open actions', hint: 'A warning or error appears on your IMS bell.', permission: 'internal' },
  { id: 'PO_BOOKED_IN', name: 'PO booked in by the warehouse', hint: 'The 3PL books in a purchase order, in part or in full.', permission: 'purchasing' },
  { id: 'RETURN_REQUEST', name: 'New return request', hint: 'A customer files a return request in the shop.', permission: 'sales' },
] as const satisfies ReadonlyArray<{ id: string; name: string; hint: string; permission: Permission }>

export type PushTypeId = (typeof PUSH_TYPES)[number]['id']

export function pushType(id: string) {
  return PUSH_TYPES.find((type) => type.id === id) ?? null
}

/** Whether the role of the person who paired the scanner may see this type. An unknown id is never allowed. */
export function mayReceivePushType(role: string, id: string): boolean {
  const type = pushType(id)
  return type !== null && hasPermission(role as Parameters<typeof hasPermission>[0], type.permission)
}
