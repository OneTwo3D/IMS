/**
 * ASKING BEFORE A PAGE WITH SOMETHING UNSAVED IS LEFT, for the ways that load no new document: the page registers a guard, and whatever navigates from outside it (the search, the menus in
 * the top bar) asks `mayLeave` first. The browser's Back is not asked of anybody, so `createBackGuard` puts one extra history entry over the page and answers the step off it (and Forward).
 * Closing, reloading and links on the page are the business of the page itself.
 */

const guards = new Set<() => boolean>()

/** `mayGo` answers whether the page may be left. Returns the way to take the guard off again. */
export function registerLeaveGuard(mayGo: () => boolean): () => void {
  guards.add(mayGo)
  return () => { guards.delete(mayGo) }
}

export const mayLeave = (): boolean => [...guards].every((mayGo) => mayGo())

type Pop = (event: PopStateEvent) => void
const pops = new Set<Pop>()

/**
 * The browser sends `popstate` to the window itself and runs its listeners in the order they were added, capturing or not. A page that is mounted again in the same document would be after the
 * router's, which draws the other page first. So there is one listener for the whole application, `popped`, added before the router's (components/layout/history-listener.tsx), and a page's
 * guard registers with it here. Returns the way to take it off again.
 */
export function onPop(pop: Pop): () => void {
  pops.add(pop)
  return () => { pops.delete(pop) }
}

export const popped = (event: PopStateEvent): void => {
  for (const pop of pops) pop(event)
}

type BackGuardArgs = {
  history: { readonly state: unknown; pushState(state: unknown, title: string, url?: string): void; replaceState(state: unknown, title: string): void; back(): void }
  /** The address now, as path and query. */
  url: () => string
  unsaved: () => boolean
  /** Asks the person; true: leave. */
  ask: () => boolean
  /** Runs a moment later, and only where the page is then still shown and not on its way out. */
  later: (run: () => void) => void
}

const MARK = 'imsLeaveGuard'
const isMarked = (state: unknown) => Boolean((state as Record<string, unknown> | null)?.[MARK])
const marked = (state: unknown) => ({ ...(state as Record<string, unknown> | null), [MARK]: true })

/**
 * `arm` while something is unsaved (once is enough; it stays). `pop` answers a popstate and has to run before the router's listener (`onPop`): where the person stays, it stops the event so that
 * the router never hears of the step.
 *
 * A page that is reloaded, or shown again, while the history stands on the extra entry has it already: the guard takes it as its own and adds none, so that one press of Back still leaves.
 * Two things are left: after going away by a link and back again the old extra entry can lie in the history, unmarked by the router, and Back is then pressed once more; and staying after a
 * jump over several entries at once drops the entries jumped over, because the only way back to the page is to add to the history. A refused Forward has the same cause: the page is put on top
 * of the page Forward led to, so a later Back with Leave goes there, not to the page before this one.
 */
export function createBackGuard({ history, url, unsaved, ask, later }: BackGuardArgs) {
  let armed: { url: string; state: unknown } | null = isMarked(history.state) ? { url: url(), state: history.state } : null
  const arm = () => {
    if (armed) return
    armed = { url: url(), state: history.state }
    if (!isMarked(armed.state)) history.pushState(marked(armed.state), '')
  }
  return {
    arm,
    /** The router writes the state of its entry anew when the page is read again (after a save), and the mark goes with it: it is put back, so that a reload finds it. */
    keep() {
      // An entry without any state is a step to a place on the page, which the router did not write: it is left as it is.
      if (armed && url() === armed.url && history.state !== null && !isMarked(history.state)) history.replaceState(marked(history.state), '')
    },
    pop(event: { state: unknown; stopImmediatePropagation(): void }) {
      // Forward onto the extra entry again, or a step to a place on the same page (the link past the navigation; it has no state): nothing is left.
      if (!armed || isMarked(event.state) || (event.state === null && url() === armed.url)) return
      const from = armed.url
      const here = url() === from
      if (unsaved() && !ask()) {
        event.stopImmediatePropagation()
        history.pushState(marked(armed.state), '', armed.url)
        return
      }
      armed = null
      // Where there was nothing to go back to, or Back ended on an older entry of this page, the page is still here with what was typed: the guard goes on again.
      later(() => { if (unsaved() && url() === from) arm() })
      // One step off the extra entry ends on the page's own: one more goes where Back meant to go. A jump further has already got there.
      if (here) {
        event.stopImmediatePropagation()
        history.back()
      }
    },
  }
}
