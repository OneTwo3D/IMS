import assert from 'node:assert/strict'
import test from 'node:test'

import { createBackGuard, mayLeave, registerLeaveGuard } from '@/lib/navigation/leave-guard'

test('I4: a client navigation is asked of every guard, and a page without one is left freely', () => {
  assert.equal(mayLeave(), true)
  const off = registerLeaveGuard(() => false)
  assert.equal(mayLeave(), false)
  off()
  assert.equal(mayLeave(), true)
})

/** A browser history with the entry before the page and the page's own. */
function rig() {
  const entries: { url: string; state: unknown }[] = [{ url: '/before', state: { n: 0 } }, { url: '/editor', state: { n: 1 } }]
  let at = 1
  let pop: (() => void) | null = null
  let stopped = 0
  let asked = 0
  const state = { unsaved: true, stay: true }
  const go = (by: number) => { at += by; guard.pop({ state: entries[at]!.state, stopImmediatePropagation: () => { stopped += 1 } }); pop?.() }
  const history = {
    get state() { return entries[at]!.state },
    pushState(next: unknown, _title: string, url?: string) { entries.splice(at + 1); entries.push({ url: url ?? entries[at]!.url, state: next }); at += 1 },
    back() { go(-1) },
  }
  const guard = createBackGuard({ history, url: () => entries[at]!.url, unsaved: () => state.unsaved, ask: () => { asked += 1; return !state.stay } })
  return { guard, state, go, url: () => entries[at]!.url, stopped: () => stopped, asked: () => asked, length: () => entries.length, on: (fn: () => void) => { pop = fn } }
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
