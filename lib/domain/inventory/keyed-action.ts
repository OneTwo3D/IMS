/**
 * Keyed operator actions on the Goods in page (pure, no React).
 *
 * A booking whose reply never arrived may or may not have happened. Its request key AND original payload are kept here until the outcome is
 * known, whatever the operator selects or scans meanwhile: the only way to repeat it is with that key and payload, and no new booking for the
 * same item starts until then. A reload empties the store, and then shows current stock.
 *
 * The action and the list refresh fail separately and are reported separately: once the server has answered, the key is spent.
 */
export type UnresolvedAction<P> = { itemId: string; key: string; payload: P }

export class UnresolvedActions<P> {
  private readonly byItem = new Map<string, UnresolvedAction<P>>()

  get(itemId: string): UnresolvedAction<P> | null {
    return this.byItem.get(itemId) ?? null
  }

  list(): UnresolvedAction<P>[] {
    return [...this.byItem.values()]
  }

  add(action: UnresolvedAction<P>): void {
    this.byItem.set(action.itemId, action)
  }

  resolve(itemId: string): void {
    this.byItem.delete(itemId)
  }
}

export type KeyedActionOutcome =
  /** Booked. `refreshed: false` means only the list could not be reloaded: the key is spent and the action must not be repeated. */
  | { kind: 'done'; refreshed: boolean }
  | { kind: 'refused'; message: string }
  /** The server never answered: the action stays unresolved, to be retried with the same key and payload. */
  | { kind: 'no-answer' }
  /** An earlier action on this item is unresolved: nothing was sent. */
  | { kind: 'blocked' }

export async function runKeyedAction<P>(input: {
  store: UnresolvedActions<P>
  itemId: string
  /** A new booking; omit to retry the unresolved one with its original key and payload. */
  payload?: P
  newKey: () => string
  action: (key: string, payload: P) => Promise<{ ok: true } | { ok: false; message: string }>
  onBooked: (payload: P) => void
  refresh: () => Promise<void>
}): Promise<KeyedActionOutcome> {
  const unresolved = input.store.get(input.itemId)
  let pending: UnresolvedAction<P>
  if (input.payload === undefined) {
    if (!unresolved) return { kind: 'blocked' }
    pending = unresolved
  } else {
    if (unresolved) return { kind: 'blocked' }
    pending = { itemId: input.itemId, key: input.newKey(), payload: input.payload }
    input.store.add(pending)
  }

  let result: { ok: true } | { ok: false; message: string }
  try {
    result = await input.action(pending.key, pending.payload)
  } catch {
    return { kind: 'no-answer' }
  }
  input.store.resolve(input.itemId)
  if (!result.ok) return { kind: 'refused', message: result.message }
  input.onBooked(pending.payload)
  try {
    await input.refresh()
  } catch {
    return { kind: 'done', refreshed: false }
  }
  return { kind: 'done', refreshed: true }
}
