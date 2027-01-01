import { atMost, TooSlow } from '@/lib/connectors/deadline'

/**
 * WHAT THIS PROCESS REMEMBERS OF A READ, by key: for 5 minutes from the moment the read was asked. From 4 minutes on a caller gets the value at
 * once while one read runs behind it; from 5 minutes on callers wait for the one read. All who ask at the same moment share one read. A remembered
 * value is frozen: no caller can change it for the others.
 *
 * A read that fails (it throws, its answer is not good, or it has not answered after 75 seconds) is answered again for 10 seconds instead of being
 * asked again, so that not every caller starts a new wait while its source is down. It never takes the place of a value inside its 5 minutes. An
 * answer that comes after the 75 seconds is dropped. An age below zero (a clock set back) counts as over.
 *
 * Where a lifetime is given (`lifetime`), each value lasts as long as that says for it, in place of the 5 minutes, and none is read ahead.
 */

export const REMEMBERED_MS = 5 * 60_000
export const REFRESH_AFTER_MS = 4 * 60_000
export const FAILED_MS = 10_000
/** How long a read is waited for: above the longest limit of a read behind it (the catalogue's 60 seconds). */
export const READ_LIMIT_MS = 75_000

type Entry<T> = { held?: { value: T; readAt: number }; failed?: { at: number; again: () => Promise<T> }; pending?: Promise<T> }

const young = (since: number, limit: number, at: number) => at >= since && at - since < limit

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

  /** `maxKeys`: past it the key read, or failed, longest ago goes. `good`: whether an answer may be remembered as a value. */
  constructor(
    private readonly maxKeys = 1,
    private readonly good: (value: T) => boolean = () => true,
    private readonly lifetime?: (value: T) => number,
  ) {}

  get(key: string, read: () => Promise<T>, now: () => number): Promise<T> {
    let entry = this.entries.get(key)
    if (!entry) this.entries.set(key, (entry = {}))
    const at = now()
    const failed = entry.failed && young(entry.failed.at, FAILED_MS, at) ? entry.failed : undefined
    const { held } = entry
    if (held) {
      if (young(held.readAt, this.lifetime?.(held.value) ?? REMEMBERED_MS, at)) {
        // A refresh that fails leaves the value to the end of its time.
        if (!this.lifetime && !young(held.readAt, REFRESH_AFTER_MS, at) && !entry.pending && !failed) this.start(key, entry, read, now).catch(() => {})
        return Promise.resolve(held.value)
      }
      entry.held = undefined
    }
    return entry.pending ?? failed?.again() ?? this.start(key, entry, read, now)
  }

  private start(key: string, entry: Entry<T>, read: () => Promise<T>, now: () => number): Promise<T> {
    const readAt = now() // the age is that of the asking: the data is at least that old
    const pending = atMost((async () => read())(), READ_LIMIT_MS)
      .then(
        (value) => {
          if (this.good(value)) {
            entry.failed = undefined
            entry.held = { value: freeze(value), readAt }
            this.keep(key, entry, now())
          } else {
            this.fail(key, entry, now(), () => Promise.resolve(freeze(value)))
          }
          return value
        },
        (error: unknown) => {
          if (error instanceof TooSlow) console.warn('[cart] a remembered read did not answer in time')
          this.fail(key, entry, now(), () => Promise.reject(error))
          throw error
        },
      )
      .finally(() => { entry.pending = undefined })
    entry.pending = pending
    return pending
  }

  /** The age of a value that is still held is not renewed by a failure, so neither is its place. */
  private fail(key: string, entry: Entry<T>, at: number, again: () => Promise<T>): void {
    entry.failed = { at, again }
    if (!entry.held) this.keep(key, entry, at)
  }

  /** Puts the key at the end of the line and lets the first ones go while there are too many. */
  private keep(key: string, entry: Entry<T>, at: number): void {
    if (this.entries.get(key) !== entry) return // pushed out while it was read
    this.entries.delete(key)
    this.entries.set(key, entry)
    // A key whose failure is over holds nothing and is let go; one whose first read still runs holds nothing and pushes nothing out.
    const holds = (other: Entry<T>) => other.held !== undefined || (other.failed !== undefined && young(other.failed.at, FAILED_MS, at))
    for (const [name, other] of this.entries) if (!other.pending && !holds(other)) this.entries.delete(name)
    let over = [...this.entries.values()].filter(holds).length - this.maxKeys
    for (const [oldest, other] of this.entries) {
      if (over <= 0) break
      if (!holds(other)) continue
      this.entries.delete(oldest)
      over -= 1
    }
  }
}
