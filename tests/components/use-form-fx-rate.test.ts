import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import type { FormFxRate } from '@/lib/currencies/form-fx-rate'
import { mountClientComponent } from '../fixtures/render-client-component'

let pending: Array<{ currency: string; resolve: (r: FormFxRate) => void; reject: (e: unknown) => void }> = []
mock.module('@/app/actions/currencies', {
  namedExports: {
    getFormFxRate: (currency: string) => new Promise<FormFxRate>((resolve, reject) => { pending.push({ currency, resolve, reject }) }),
  },
})

async function mountHook() {
  const { useFormFxRate } = await import('@/components/currencies/use-form-fx-rate')
  let current!: ReturnType<typeof useFormFxRate>
  const m = mountClientComponent(() => { current = useFormFxRate({ state: 'base' }); return null }, {})
  m.render()
  return { get: () => { m.render(); return current } }
}

const ok = (rate: number): FormFxRate => ({ state: 'ok', rate, fetchedAt: '2026-11-29T00:00:00Z', source: 'aelia', manualOverride: false })
const tick = () => new Promise((r) => setImmediate(r))

test('fxFor names the currency the rate was requested for, immediately, while the rate is still loading', async () => {
  pending = []
  const h = await mountHook()
  assert.equal(h.get().fxFor, null)
  h.get().load('EUR', false)
  assert.equal(h.get().fxFor, 'EUR')
  assert.equal(h.get().fx, null)
})

test('a base currency resolves at once and fxFor follows', async () => {
  pending = []
  const h = await mountHook()
  h.get().load('GBP', true)
  assert.deepEqual(h.get().fx, { state: 'base' })
  assert.equal(h.get().fxFor, 'GBP')
})

test('an answer for a currency that is no longer the latest request is dropped', async () => {
  pending = []
  const h = await mountHook()
  const resolved: string[] = []
  h.get().load('EUR', false, () => resolved.push('EUR'))
  h.get().load('USD', false, () => resolved.push('USD'))
  pending[0].resolve(ok(1.1))
  await tick()
  assert.equal(h.get().fx, null)
  assert.equal(h.get().fxFor, 'USD')
  pending[1].resolve(ok(1.3))
  await tick()
  const fx = h.get().fx
  assert.equal(fx?.state, 'ok')
  assert.deepEqual(resolved, ['USD'])
})

test('a lookup that throws is a missing rate flagged as a lookup failure, not as a missing table rate', async () => {
  pending = []
  const h = await mountHook()
  h.get().load('EUR', false)
  pending[0].reject(new Error('db down'))
  await tick()
  const fx = h.get().fx
  assert.equal(fx?.state, 'missing')
  assert.equal(fx?.state === 'missing' && fx.lookupFailed, true)
  // a real refusal from the server carries no such flag
  h.get().load('JPY', false)
  pending[1].resolve({ state: 'missing', currency: 'JPY', message: 'No exchange rate for JPY yet' })
  await tick()
  const refusal = h.get().fx
  assert.equal(refusal?.state === 'missing' && refusal.lookupFailed, undefined)
})
