/**
 * ASKING BEFORE A PAGE WITH SOMETHING UNSAVED IS LEFT, for the ways that load no new document: the page registers a guard, and whatever navigates from outside it (the search, the menus in
 * the top bar) asks `mayLeave` first. The browser's Back is not asked of anybody, so `createBackGuard` puts one extra history entry over the page and answers the step off it.
 * Closing, reloading and links on the page are the business of the page itself.
 */

const guards = new Set<() => boolean>()

/** `mayGo` answers whether the page may be left. Returns the way to take the guard off again. */
export function registerLeaveGuard(mayGo: () => boolean): () => void {
  guards.add(mayGo)
  return () => { guards.delete(mayGo) }
}

export const mayLeave = (): boolean => [...guards].every((mayGo) => mayGo())

type BackGuardArgs = {
  history: { readonly state: unknown; pushState(state: unknown, title: string, url?: string): void; back(): void }
  /** The address now, as path and query. */
  url: () => string
  unsaved: () => boolean
  /** Asks the person; true: leave. */
  ask: () => boolean
}

const MARK = 'imsLeaveGuard'
const marked = (state: unknown) => ({ ...(state as Record<string, unknown> | null), [MARK]: true })

/**
 * `arm` while something is unsaved (once is enough; it stays). `pop` is the popstate listener, which has to run before the router's: where the person stays, it stops the event so that the
 * router never hears of the step.
 */
export function createBackGuard({ history, url, unsaved, ask }: BackGuardArgs) {
  let armed: { url: string; state: unknown } | null = null
  return {
    arm() {
      if (armed) return
      armed = { url: url(), state: history.state }
      history.pushState(marked(armed.state), '')
    },
    pop(event: { state: unknown; stopImmediatePropagation(): void }) {
      // Forward onto the extra entry again: nothing is left.
      if (!armed || (event.state as Record<string, unknown> | null)?.[MARK]) return
      const here = url() === armed.url
      if (unsaved() && !ask()) {
        event.stopImmediatePropagation()
        history.pushState(marked(armed.state), '', armed.url)
        return
      }
      armed = null
      // One step off the extra entry ends on the page's own: one more goes where Back meant to go. A jump further has already got there.
      if (here) {
        event.stopImmediatePropagation()
        history.back()
      }
    },
  }
}
