/**
 * Whole histories of a return case's refunds against a real database: refunds of amounts only, mixed cases, a refund waiting over nightly
 * batches, and random histories. The books are compared with a model that knows only what was sent, what came back and what money was paid.
 * RETURN_REFUND_SEEDS widens the random run.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import test from 'node:test'

import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const n = (value: unknown) => Number(value ?? 0)
const today = () => new Date().toISOString().slice(0, 10)
const layers = [{ wh: 'A' as const, qty: 5, cost: 4 }]
const one = { lines: [5], layers }

const pay = async (w: CaseRefundWorld, caseId: string, refundId: string, paidGross?: number) =>
  (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank', actorId: null, ...(paidGross === undefined ? {} : { paidGross }) })
const withdraw = async (w: CaseRefundWorld, caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId, actorId: null })
const stageOf = async (w: CaseRefundWorld, caseId: string) => (await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId } })).stage

test('scenario C: money without goods, with everything still to ship and after it was sent', { skip }, async () => {
  for (const sent of [false, true]) {
    for (const batched of [true, false]) {
      await withCaseRefunds(one, async (w) => {
        if (batched) await w.batch()
        if (sent) { await w.ship(); if (batched) await w.batch() }
        const caseId = await w.open('CANCEL', 0, { amounts: [{ kind: 'GOODWILL', agreedNet: 5 }] })
        const made = await w.request(caseId)
        await w.post()
        assert.equal(await stageOf(w, caseId), 'REFUND_DUE')
        await pay(w, caseId, made.refundId)
        assert.equal(await stageOf(w, caseId), 'CLOSED')
        await assertFinished(w, { sent: 5, kept: 45 }, `sent ${sent} batched ${batched}`)
      })
    }
  }
})

test('mixed: one line comes back, the other is not sent; two refunds', { skip }, async () => {
  for (const batched of [true, false]) {
    await withCaseRefunds({ lines: [3, 2], layers, vat: 0.2 }, async (w) => {
      const label = `batched ${batched}`
      if (batched) await w.batch()
      await w.ship([3, 0])
      if (batched) await w.batch()
      await w.openCase('UNKNOWN', [2, 2])
      await w.service.approveReturnCase(w.caseId, { actorId: null, lines: [{ caseLineId: w.caseLines[0]!, route: 'RETURN' }, { caseLineId: w.caseLines[1]!, route: 'CANCEL' }] }, new Date())
      const cancelled = await w.request(w.caseId)
      await w.post()
      await pay(w, w.caseId, cancelled.refundId)
      assert.equal(await stageOf(w, w.caseId), 'WAITING_GOODS', label)
      await w.book(0, 2)
      await w.post()
      assert.equal(await stageOf(w, w.caseId), 'REFUND_DUE', label)
      const returned = await w.request(w.caseId)
      await w.post()
      await pay(w, w.caseId, returned.refundId)
      assert.equal(await stageOf(w, w.caseId), 'CLOSED', label)
      await assertFinished(w, { sent: 1, kept: 10 }, label)
    })
  }
})

test('a refund that waits over nightly batches, and a refund paid before the goods are back', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    const caseId = await w.open('CANCEL', 2)
    const made = await w.request(caseId)
    await w.batch(); await w.batch()
    await pay(w, caseId, made.refundId)
    await assertFinished(w, { sent: 3, kept: 30 }, 'waiting over batches')
  })
  await withCaseRefunds(one, async (w) => {
    await w.batch(); await w.ship(); await w.batch()
    await w.openCase('UNKNOWN', [2]); await w.approve()
    const made = await w.request(w.caseId, { payBeforeGoods: { reason: 'long standing customer' } })
    await w.post()
    await pay(w, w.caseId, made.refundId)
    assert.equal(await stageOf(w, w.caseId), 'WAITING_GOODS')
    await w.book(0, 2)
    await w.post()
    assert.equal(await stageOf(w, w.caseId), 'CLOSED')
    await assertFinished(w, { sent: 3, kept: 30 }, 'paid before the goods')
  })
})

// ---- random histories ----

function random(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { int: (from: number, to: number) => from + Math.floor(next() * (to - from + 1)), chance: (p: number) => next() < p }
}

async function history(seed: number) {
  const r = random(seed)
  const money = [{}, { vat: 0.2 }, { currency: 'EUR', fx: 1.25 }][r.int(0, 2)]!
  const vat = 'vat' in money ? money.vat! : 0
  const steps: string[] = []
  try {
    await withCaseRefunds({ ...one, ...money }, async (w) => {
      let batches = 0
      const maybeBatch = async () => { if (r.chance(0.5)) { steps.push('batch'); batches++; await w.batch() } }
      let paid = 0
      let paidUnits = 0
      /**
       * Request, perhaps withdraw and ask again, pay what was asked or a little less. A unit is proposed at its own price (10 of the
       * line's 50): money held back on one unit does not raise what is proposed for another.
       */
      const refund = async (caseId: string, units: number) => {
        const batchedBefore = batches > 0
        let made = await w.request(caseId)
        steps.push('request')
        if (r.chance(0.7)) await w.post()
        await maybeBatch()
        if (r.chance(0.25)) {
          steps.push('withdraw')
          const netted = (await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId } })).deferralAdjustmentRef !== null
          if (netted) {
            // The order's first batch ran while the refund waited and took it out of the deferral: it can only be paid.
            assert.equal(batchedBefore, false, `seed ${seed}: netted by a later first batch only`)
            await assert.rejects(() => withdraw(w, caseId, made.refundId), /cannot take back/)
          } else {
            await withdraw(w, caseId, made.refundId)
            await maybeBatch()
            made = await w.request(caseId)
          }
        }
        await w.post()
        const less = r.chance(0.3) ? 3 : 0
        const proposed = Math.min(10 * (paidUnits + units) - 10 * paidUnits, Math.round((50 - paid) * 100) / 100)
        assert.equal(n((await w.refunds()).at(-1)!.totalForeign), proposed, `seed ${seed}: proposed`)
        const amount = Math.round((proposed - less) * 100) / 100
        steps.push(`pay ${amount}`)
        await pay(w, caseId, made.refundId, less ? Math.round(amount * (1 + vat) * 100) / 100 : undefined)
        paid = Math.round((paid + amount) * 100) / 100
        paidUnits += units
        await w.post()
        await maybeBatch()
      }

      await maybeBatch()
      const shipped = r.int(0, 5)
      if (shipped > 0) { steps.push(`ship ${shipped}`); await w.ship([shipped]); await maybeBatch() }
      const cancelled = shipped < 5 && r.chance(0.8) ? r.int(1, 5 - shipped) : 0
      if (cancelled) {
        steps.push(`cancel ${cancelled}`)
        await refund(await w.open('CANCEL', cancelled), cancelled)
      }
      const returned = shipped > 0 && (r.chance(0.8) || !cancelled) ? r.int(1, shipped) : 0
      if (returned) {
        steps.push(`return ${returned}`)
        await w.openCase('UNKNOWN', [returned])
        await w.approve()
        await w.book(0, returned)
        await w.post()
        await maybeBatch()
        await refund(w.caseId, returned)
      }
      await assertFinished(w, { sent: 5 - cancelled - returned, kept: 50 - paid, fx: 'fx' in money ? money.fx : 1 }, `seed ${seed}`)
      const open = await w.db.returnCase.count({ where: { orderId: w.s.orderId, stage: { not: 'CLOSED' } } })
      assert.equal(open, 0, `seed ${seed}: every case is closed`)
      const refunded = (await w.refunds()).reduce((sum, row) => sum + n(row.totalForeign), 0)
      assert.equal(Math.round(refunded * 100) / 100, paid, `seed ${seed}: the refunds add up to what was paid`)
    })
    return null
  } catch (error) {
    return `seed ${seed} [${'currency' in money ? 'EUR' : `VAT ${vat}`}; ${steps.join(', ')}]: ${(error as Error).message.slice(0, 500)}`
  }
}

test('random histories: ship, cancel, return, batch, withdraw and pay in any order', { skip, timeout: 3_600_000 }, async () => {
  const [from, to] = process.env.RETURN_REFUND_SEEDS ? process.env.RETURN_REFUND_SEEDS.split('-').map(Number) : [1, 8]
  const failures: string[] = []
  for (let seed = from!; seed <= (to ?? from)!; seed++) {
    const failure = await history(seed)
    if (failure) failures.push(failure)
  }
  assert.deepEqual(failures, [])
})
