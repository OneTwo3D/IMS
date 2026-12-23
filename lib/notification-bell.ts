/**
 * THE BELL'S RULE: which Notification rows a user sees — their own, and broadcasts (no recipient). Shared by the bell
 * (app/api/notifications/route.ts) and the scanner's "open actions" push, so the two cannot drift apart.
 *
 * Broadcasts are internal messages: pass `broadcasts: false` for a principal without the `internal` permission.
 */
export function bellNotificationWhere(userId: string, { broadcasts = true }: { broadcasts?: boolean } = {}): { OR: Array<{ userId: string | null }> } {
  return { OR: broadcasts ? [{ userId }, { userId: null }] : [{ userId }] }
}
