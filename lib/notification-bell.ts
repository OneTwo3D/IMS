/**
 * THE BELL'S RULE: which Notification rows a user sees — their own, and broadcasts (no recipient). Shared by the bell
 * (app/api/notifications/route.ts) and the scanner's "open actions" push, so the two cannot drift apart.
 */
export function bellNotificationWhere(userId: string): { OR: Array<{ userId: string | null }> } {
  return { OR: [{ userId }, { userId: null }] }
}
