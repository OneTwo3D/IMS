import assert from 'node:assert/strict'
import test from 'node:test'

import { createBackGuard, mayLeave, onPop, popped, registerLeaveGuard } from '@/lib/navigation/leave-guard'

test('I4: a client navigation is asked of every guard, and a page without one is left freely', () => {
  assert.equal(mayLeave(), true)
  const off = registerLeaveGuard(() => false)
  assert.equal(mayLeave(), false)
  off()
  assert.equal(mayLeave(), true)
})

test('P1: the one popstate listener calls the guards that are registered, and none after they are taken off', () => {
  const seen: unknown[] = []
  const event = { state: 1 } as PopStateEvent
  popped(event)
  const off = onPop((each) => seen.push(each))
  popped(event)
  off()
  popped(event)
  assert.deepEqual(seen, [event])
})

type Entry = { url: string; state: unknown }

/** A browser history: by default the entry before the page and the page's own, on the second. A step off either end does nothing, as in a browser. */
function rig(entries: Entry[] = [{ url: '/before', state: { n: 0 } }, { url: '/editor', state: { n: 1 } }]) {
  let at = entries.length - 1
  let stopped = 0
  let asked = 0
  const timers: (() => void)[] = []
  const state = { unsaved: true, stay: true }
  const go = (by: number) => {
    if (at + by < 0 || at + by >= entries.length) return
    at += by
    guard.pop({ state: entries[at]!.state, stopImmediatePropagation: () => { stopped += 1 } })
  }
  const history = {
    get state() { return entries[at]!.state },
    pushState(next: unknown, _title: string, url?: string) { entries.splice(at + 1); entries.push({ url: url ?? entries[at]!.url, state: next }); at += 1 },
    replaceState(next: unknown) { entries[at] = { url: entries[at]!.url, state: next } },
    back() { go(-1) },
  }
  const guard = createBackGuard({ history, url: () => entries[at]!.url, unsaved: () => state.unsaved, ask: () => { asked += 1; return !state.stay }, later: (run) => { timers.push(run) } })
  /** The page is still there a moment later. */
  const wait = () => { for (const run of timers.splice(0)) run() }
  return { guard, state, go, wait, entries, url: () => entries[at]!.url, stopped: () => stopped, asked: () => asked, length: () => entries.length }
}

test('I4: Back with something unsaved asks, and stays on refusal', () => {
  const page = rig()
  page.guard.arm()
  page.guard.arm()
  assert.equal(page.length(), 3, 'one extra entry, once')
  page.go(-1)
  assert.deepEqual([page.asked(), page.url(), page.stopped()], [1, '/editor', 1])
  page.go(-1)
  assert.deepEqual([page.asked(), page.url()], [2, '/editor'])
  page.state.stay = false
  page.go(-1)
  assert.deepEqual([page.asked(), page.url()], [3, '/before'])
})

test('I4: Back after saving leaves without a question, in one press', () => {
  const page = rig()
  page.guard.arm()
  page.state.unsaved = false
  page.go(-1)
  assert.deepEqual([page.asked(), page.url()], [0, '/before'])
})

test('I4: a jump over several entries is asked about too', () => {
  const page = rig()
  page.guard.arm()
  page.go(-2)
  assert.deepEqual([page.asked(), page.url(), page.stopped()], [1, '/editor', 1])
  page.state.stay = false
  // The history is now the page before and the page again.
  page.go(-1)
  assert.deepEqual([page.url(), page.stopped()], ['/before', 1], 'the navigation itself goes on to the router')
})

test('N1: after Leave in a tab with nothing before the page, the guard is on again', () => {
  const page = rig([{ url: '/editor', state: { n: 1 } }])
  page.guard.arm()
  page.state.stay = false
  page.go(-1)
  assert.deepEqual([page.asked(), page.url()], [1, '/editor'])
  page.wait()
  page.state.stay = true
  page.go(-1)
  assert.deepEqual([page.asked(), page.url(), page.length()], [2, '/editor', 2])
})

test('N1: after Leave that ends on an older entry of the same page, the guard is on again', () => {
  const page = rig([{ url: '/editor', state: { n: 0 } }, { url: '/editor', state: { n: 1 } }])
  page.guard.arm()
  page.state.stay = false
  page.go(-1)
  page.wait()
  page.state.stay = true
  page.go(-1)
  assert.deepEqual([page.asked(), page.url()], [2, '/editor'])
})

test('N1: after Leave that did go, nothing is pushed over the other page', () => {
  const page = rig()
  page.guard.arm()
  page.state.stay = false
  page.go(-1)
  assert.equal(page.url(), '/before')
  const length = page.length()
  page.wait()
  assert.equal(page.length(), length)
})

test('P4: a step to a place on the page is not taken for Back, and its entry is not marked', () => {
  const page = rig([{ url: '/before', state: {} }, { url: '/editor', state: { n: 1 } }])
  page.guard.arm()
  // What a link to `#main-content` does: an entry without state at the same address, and a popstate.
  page.entries.push({ url: '/editor', state: null })
  page.go(1)
  page.guard.keep()
  assert.deepEqual([page.asked(), page.url(), page.length(), page.entries[3]!.state], [0, '/editor', 4, null])
})

test('N9: the mark the router takes off the entry is put back, on the page\'s own entries only', () => {
  const page = rig()
  page.guard.keep()
  assert.deepEqual(page.entries[1]!.state, { n: 1 }, 'nothing before the guard is on')
  page.guard.arm()
  // What the router does when the page is read again.
  page.entries[2]!.state = { n: 2 }
  page.guard.keep()
  assert.deepEqual([page.entries[2]!.state, page.length()], [{ n: 2, imsLeaveGuard: true }, 3])
  page.state.stay = false
  page.go(-1)
  page.guard.keep()
  assert.equal(page.entries[1]!.state && (page.entries[1]!.state as { imsLeaveGuard?: boolean }).imsLeaveGuard, undefined)
})

test('N9: a page that arrives on the extra entry adds none, and one press of Back leaves it', () => {
  const page = rig([{ url: '/before', state: {} }, { url: '/editor', state: { n: 1 } }, { url: '/editor', state: { n: 1, imsLeaveGuard: true } }])
  page.state.unsaved = false
  page.go(-1)
  assert.deepEqual([page.asked(), page.url()], [0, '/before'])
  const typed = rig([{ url: '/before', state: {} }, { url: '/editor', state: { n: 1 } }, { url: '/editor', state: { n: 1, imsLeaveGuard: true } }])
  typed.guard.arm()
  assert.equal(typed.length(), 3)
  typed.go(-1)
  assert.deepEqual([typed.asked(), typed.url()], [1, '/editor'])
})
