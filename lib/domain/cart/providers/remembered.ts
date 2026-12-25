/**
 * WHAT THIS PROCESS REMEMBERS OF A READ, by key: for 5 minutes from the moment the read was asked. From 4 minutes on a caller gets the value at
 * once while one read runs behind it; from 5 minutes on callers wait for the one read. All who ask at the same moment share one read. A read
 * that threw, or whose answer is not good, is never remembered. A remembered value is frozen: no caller can change it for the others.
 */

export const REMEMBERED_MS = 5 * 60_000
export const REFRESH_AFTER_MS = 4 * 60_000

type Entry<T> = { held?: { value: T; readAt: number }; pending?: Promise<T> }

const refuseChange = (): never => { throw new TypeError('A remembered value cannot be changed') }

/** Freezes objects and arrays all the way down. `Object.freeze` does not reach what a Map or Set holds, so their writing methods refuse. */
export function freeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  if (value instanceof Map || value instanceof Set) {
    for (const item of value.values()) freeze(item)
    for (const name of ['set', 'add', 'delete', 'clear']) if (name in value) Object.defineProperty(value, name, { value: refuseChange })
  } else {
    for (const item of Object.values(value)) freeze(item)
  }
  return Object.freeze(value)
}

export class Remembered<T> {
  private readonly entries = new Map<string, Entry<T>>()

  /** `maxKeys`: past it the key read longest ago goes. `good`: whether an answer may be remembered. */
  constructor(private readonly maxKeys = 1, private readonly good: (value: T) => boolean = () => true) {}

  get(key: string, read: () => Promise<T>, now: () => number): Promise<T> {
    let entry = this.entries.get(key)
    if (!entry) this.entries.set(key, (entry = {}))
    const { held } = entry
    if (held) {
      const age = now() - held.readAt
      if (age < REMEMBERED_MS) {
        // A refresh that fails leaves the value to the end of its time.
        if (age >= REFRESH_AFTER_MS && !entry.pending) this.start(key, entry, read, now).catch(() => {})
        return Promise.resolve(held.value)
      }
      entry.held = undefined
    }
    return entry.pending ?? this.start(key, entry, read, now)
  }

  private start(key: string, entry: Entry<T>, read: () => Promise<T>, now: () => number): Promise<T> {
    const readAt = now() // the age is that of the asking: the data is at least that old
    const pending = (async () => read())()
      .then((value) => {
        if (this.good(value)) this.keep(key, entry, { value: freeze(value), readAt })
        return value
      })
      .finally(() => {
        entry.pending = undefined
        if (!entry.held && this.entries.get(key) === entry) this.entries.delete(key)
      })
    entry.pending = pending
    return pending
  }

  private keep(key: string, entry: Entry<T>, held: Entry<T>['held']): void {
    entry.held = held
    if (this.entries.get(key) !== entry) return // pushed out while it was read
    this.entries.delete(key)
    this.entries.set(key, entry)
    // Only what holds a value counts: a read still running, or one that fails, pushes nothing out.
    let over = [...this.entries.values()].filter((other) => other.held).length - this.maxKeys
    for (const [oldest, other] of this.entries) {
      if (over <= 0) break
      if (!other.held) continue
      this.entries.delete(oldest)
      over -= 1
    }
  }
}
