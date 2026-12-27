/**
 * What a case's refund changes for the rest of its order: other cases after a withdrawal or a short payment, a hold that was
 * there before, a proposal that would refund everything, a withdrawal whose follow-up is still owed.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const n = (value: unknown) => Number(value ?? 0)
const today = () => new Date().toISOString().slice(0, 10)
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }

const pay = async (caseId: string, refundId: string, paidGross?: number) =>
  (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank', actorId: null, ...(paidGross === undefined ? {} : { paidGross }) })
const withdraw = async (caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId, actorId: null })
const propose = async (w: CaseRefundWorld, caseId: string, how: Record<string, unknown> = {}) =>
  (await import('@/lib/domain/returns/case-refund')).proposeCaseRefund(w.db as never, caseId, how)
const endCase = async (w: CaseRefundWorld, caseId: string) =>
  (await import('@/lib/domain/returns/service')).withdrawReturnCase(caseId, { actorId: null }, new Date(), w.db)
const theCase = (w: CaseRefundWorld, id: string) => w.db.returnCase.findUniqueOrThrow({ where: { id } })
const theOrder = (w: CaseRefundWorld) => w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { status: true, returnHoldAt: true, refundStatus: true } })
const goodwill = (value: number) => ({ amounts: [{ kind: 'GOODWILL' as const, agreedNet: value }] })
const returnable = async (w: CaseRefundWorld) => (await (await import('@/lib/domain/returns/availability')).readReturnableLines(w.db as never, w.s.orderId))
  .map((line) => ({ unshipped: n(line.unshipped), shipped: n(line.shipped) }))[0]!
const reserved = async (w: CaseRefundWorld) => (await w.stock()).reserved
const warnings = async (w: CaseRefundWorld, action: string) => w.db.activityLog.findMany({ where: { entityId: w.s.orderId, action, level: 'WARNING' } })

/** Case B returns the 3 units that were sent and are booked in. */
const threeBack = async (w: CaseRefundWorld) => {
  await w.batch(); await w.ship([3]); await w.batch()
  await w.openCase('UNKNOWN', [3]); await w.approve()
  await w.book(0, 3); await w.post()
  return w.caseId
}

test('a withdrawn request gives another case what it had lost', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    const b = await threeBack(w)
    const a = await w.open('CANCEL', 2)
    await w.stated(a, 30)
    const made = await w.request(a)
    await w.post()
    assert.equal((await theCase(w, b)).stage, 'CLOSED')
    await withdraw(a, made.refundId)
    const again = await theCase(w, b)
    assert.deepEqual([again.stage, again.closedAt], ['REFUND_DUE', null])
    assert.equal((await theOrder(w)).status, 'ON_HOLD', 'case A still holds its units')
  })
})

test('a short payment gives another case what it had lost', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    await w.ship([3])
    await w.batch()
    const a = await w.open('CANCEL', 2, goodwill(30))
    const b = await w.open('CANCEL', 0, goodwill(0.01))
    await w.stated(b, 5)
    const made = await w.request(a)
    await w.post()
    assert.equal((await theCase(w, b)).stage, 'CLOSED')
    await pay(a, made.refundId, 40)
    assert.equal((await theCase(w, b)).stage, 'REFUND_DUE')
    const second = await w.request(b)
    await w.post()
    await pay(b, second.refundId)
    await w.post()
    assert.equal((await theCase(w, b)).stage, 'CLOSED')
    await assertFinished(w, { sent: 3, kept: 5 }, 'short payment')
  })
})

test('a case that ends releases an order on hold only on the record that the hold waited for payment', { skip }, async () => {
  for (const [label, how, ends, warned] of [
    ['imported on hold awaiting a bank transfer', { evidence: true }, 'PROCESSING', 0],
    ['released and put on hold again since the import', { evidence: true, heldAgain: true }, 'ON_HOLD', 1],
    ['held before this record existed, or for a reason nobody wrote down', { evidence: false }, 'ON_HOLD', 1],
    ['still not paid', { evidence: true, unpaid: true }, 'ON_HOLD', 0],
  ] as const) {
    await withCaseRefunds(one, async (w) => {
      const where = { id: w.s.orderId }
      await w.db.salesOrder.update({
        where,
        data: { status: 'ON_HOLD', paidAt: null, invoiceNumber: null, paymentMethod: 'bacs', confirmationOnReleasePendingAt: new Date(), holdAwaitsPaymentSince: how.evidence ? new Date() : null },
      })
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
      if ('heldAgain' in how) {
        await w.db.salesOrder.update({ where, data: { status: 'PENDING_PAYMENT' } })
        await w.db.salesOrder.update({ where, data: { status: 'ON_HOLD' } })
      }
      const caseId = await w.open('CANCEL', 2)
      if (!('unpaid' in how)) await w.db.salesOrder.update({ where, data: { paidAt: new Date() } })
      // The activity log is best effort and expires: nothing may rest on it.
      await w.db.activityLog.deleteMany({ where: { entityId: w.s.orderId } })
      await endCase(w, caseId)
      const order = await theOrder(w)
      assert.deepEqual([order.status, order.returnHoldAt], [ends, null], label)
      const written = await warnings(w, 'return_hold_left_on_hold')
      assert.equal(written.length, warned, label)
      if (warned) assert.match(written[0]!.description, /on hold before the return case and is now paid/)
    })
  }
})

test('a proposal that would refund everything still has its rows, and the request says what to do', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const money = await w.open('CANCEL', 0, goodwill(40))
    const made = await w.request(money); await w.post(); await pay(money, made.refundId); await w.post()
    const caseId = await w.open('CANCEL', 2)
    const proposal = await propose(w, caseId)
    assert.deepEqual(proposal.rows.map((row) => [row.qty, row.amountForeign]), [[2, 10]])
    assert.match(proposal.warning ?? '', /whole order while goods are still to be sent[\s\S]*Lower the amount[\s\S]*in a case/)
    await assert.rejects(() => w.request(caseId), /whole order while goods are still to be sent[\s\S]*Lower the amount/)
    assert.equal((await w.refunds()).length, 1)
    const lowered = await w.request(caseId, { amounts: { [proposal.rows[0]!.key]: 4 } })
    assert.equal(lowered.replayed, false)
  })
})

test('units another approved case does not want sent count as not to be sent, in either order', { skip }, async () => {
  for (const first of ['A', 'B'] as const) {
    await withCaseRefunds(one, async (w) => {
      await w.batch()
      const a = await w.open('CANCEL', 2)
      const b = await w.open('CANCEL', 3)
      await w.stated(a, 30)
      // Nothing confirmed yet, and no warehouse system: the request confirms both cases' units itself.
      await w.db.returnCaseLine.updateMany({ where: { caseId: { in: [a, b] } }, data: { stoppedQty: 0 } })
      for (const caseId of first === 'A' ? [a, b] : [b, a]) {
        const made = await w.request(caseId)
        await w.post()
        if ((await w.refunds()).at(-1)!.paymentState === 'WAITING') await pay(caseId, made.refundId)
        await w.post()
      }
      assert.deepEqual([(await theCase(w, a)).stage, (await theCase(w, b)).stage], ['CLOSED', 'CLOSED'])
      assert.equal((await theOrder(w)).returnHoldAt, null)
      await assertFinished(w, { sent: 0, kept: 0 }, `${first} first`)
    })
  }
})

test('with a warehouse system, another case\'s units count only once their stop is confirmed', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: `stop-${randomUUID()}`, active: true } })
    try {
    const a = await w.open('CANCEL', 2)
    const b = await w.open('CANCEL', 3)
    await w.stated(a, 30)
    const stopped = async (caseId: string) => (await import('@/lib/domain/returns/return-stop')).confirmStopped({ caseId, actorId: null }, new Date(), w.db)
    await stopped(a)
    assert.match((await propose(w, a)).warning ?? '', /still to be confirmed as stopped/)
    await assert.rejects(() => w.request(a), /units of another return case are still to be confirmed as stopped/)
    assert.equal((await w.refunds()).length, 0)
    await stopped(b)
    assert.equal((await propose(w, a)).warning, undefined)
    for (const caseId of [a, b]) {
      const made = await w.request(caseId)
      await w.post()
      if ((await w.refunds()).at(-1)!.paymentState === 'WAITING') await pay(caseId, made.refundId)
      await w.post()
    }
    await assertFinished(w, { sent: 0, kept: 0 }, 'stopped by a person')
    } finally {
      // Not part of the fixture's clean-up: left behind it would stop every later case confirming itself.
      await w.db.wmsConnection.delete({ where: { id: connection.id } })
    }
  })
})

test('a case cannot be withdrawn once another has refunded the whole order with its units counted as not sent', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const a = await w.open('CANCEL', 2)
    const b = await w.open('CANCEL', 3)
    await w.stated(a, 30)
    await w.request(a)
    await w.post()
    await assert.rejects(() => endCase(w, b), /refunded in full/)
    assert.equal((await theOrder(w)).status, 'ON_HOLD')
  })
})

const blockReservations = async (w: CaseRefundWorld) => {
  await w.db.$executeRawUnsafe(`CREATE FUNCTION case_refund_block() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'blocked by the test'; END $$ LANGUAGE plpgsql`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER case_refund_block BEFORE INSERT OR UPDATE ON order_allocations FOR EACH ROW WHEN (NEW."orderId" = '${w.s.orderId}') EXECUTE FUNCTION case_refund_block()`)
  return async () => {
    await w.db.$executeRawUnsafe('DROP TRIGGER case_refund_block ON order_allocations')
    await w.db.$executeRawUnsafe('DROP FUNCTION case_refund_block()')
  }
}

test('a withdrawal whose follow-up failed warns, and the sweep does it, also on a part-shipped order', { skip }, async () => {
  for (const partShipped of [false, true]) {
    await withCaseRefunds(one, async (w) => {
      await w.batch()
      if (partShipped) { await w.ship([3]); await w.batch() }
      const caseId = await w.open('CANCEL', 2)
      const made = await w.request(caseId)
      await w.post()
      const unblock = await blockReservations(w)
      const before = await reserved(w)
      const sweep = (await import('@/lib/domain/returns/case-refund-withdraw')).completeOwedWithdrawalFollowUps
      try {
        const out = await withdraw(caseId, made.refundId)
        assert.match(out.warning ?? '', /could not be reserved/)
        assert.equal((await warnings(w, 'refund_withdraw_followup_failed')).length, 1)
        await sweep({ olderThanMs: 0 })
        assert.equal((await warnings(w, 'refund_withdraw_followup_failed')).length, 1, 'said once')
        assert.equal(await reserved(w), before)
      } finally {
        await unblock()
      }
      // The sweep reads every order's withdrawals: only this one's record is judged.
      const done = async () => (await w.db.salesOrderRefundDeletion.findUniqueOrThrow({ where: { refundId: made.refundId } })).followUpsDoneAt
      await sweep()
      assert.equal(await done(), null, 'one just made is left to the request that made it')
      await sweep({ olderThanMs: 0 })
      assert.notEqual(await done(), null)
      assert.equal(await reserved(w), before + 2)
    })
  }
})

test('after a covered case is withdrawn, its refunded units are not offered again', { skip }, async () => {
  for (const [claim, out] of [[2, 4], [5, 5], [3, 3]] as const) {
    await withCaseRefunds(one, async (w) => {
      await w.batch()
      const caseId = await w.open('CANCEL', claim)
      const shop = await w.s.request(out, { noWarehouse: true })
      assert.equal(shop.success, true, shop.success ? '' : shop.error)
      if (!shop.success) return
      await w.s.queueReversals(shop.accountingSyncs)
      await w.db.salesOrderRefund.update({ where: { id: shop.createdRefund.id }, data: { accountingRetryRequired: false } })
      await w.s.release()
      if ((await theCase(w, caseId)).openQuestion) await w.goodsIn.resolveReturnCaseQuestion({ caseId, actor: { userId: null, checkedPermission: 'sales.process' } as never })
      await endCase(w, caseId)
      assert.equal((await returnable(w)).unshipped, 5 - out, `claim ${claim} shop ${out}`)
    })
  }
})

test('units still to be confirmed as stopped are not called nothing left to refund', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: `stop-${randomUUID()}`, active: true } })
    try {
      const caseId = await w.open('CANCEL', 2)
      await assert.rejects(() => propose(w, caseId), /still to be confirmed as stopped: confirm the stop first/)
      await assert.rejects(() => w.request(caseId), /still to be confirmed as stopped: confirm the stop first/)
      assert.equal((await w.refunds()).length, 0)
    } finally {
      await w.db.wmsConnection.delete({ where: { id: connection.id } })
    }
  })
})

test('leaving out every item row does not let shipping or goodwill go before the goods', { skip }, async () => {
  await withCaseRefunds({ ...one, shipping: 6 }, async (w) => {
    await w.batch(); await w.ship(); await w.batch()
    const caseId = await w.open('RETURN', 2, { amounts: [{ kind: 'SHIPPING', agreedNet: 6 }, { kind: 'GOODWILL', agreedNet: 5 }] })
    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
    const leaveOut = [`line:${line.id}`]
    for (const payBeforeGoods of [null, { reason: 'agreed' }]) {
      await assert.rejects(() => propose(w, caseId, { leaveOut, payBeforeGoods }), /goods are not booked in/)
    }
    await assert.rejects(() => w.request(caseId, { leaveOut }), /goods are not booked in/)
    assert.equal((await w.refunds()).length, 0)
  })
})

/** Switches the storefront order e-mails on for `body`, and back as they were: the database is shared with other files. */
const withConfirmationsOn = async (w: CaseRefundWorld, body: (enabledAt: Date) => Promise<void>) => {
  const keys = ['storefront_customer_email_enabled', 'storefront_customer_email_enabled_at']
  const before = await w.db.setting.findMany({ where: { key: { in: keys } } })
  const enabledAt = new Date(Date.now() - 2 * 3_600_000)
  for (const [key, value] of [[keys[0]!, 'true'], [keys[1]!, enabledAt.toISOString()]] as const) await w.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  try {
    await body(enabledAt)
  } finally {
    await w.db.setting.deleteMany({ where: { key: { in: keys } } })
    for (const row of before) await w.db.setting.create({ data: { key: row.key, value: row.value } })
  }
}

test('a release after payment queues the order confirmation exactly once, also when the shop says processing afterwards', { skip }, async () => {
  for (const [label, start, paidFirst, evidence, ends, queued] of [
    ['on hold, paid while the case held it', 'ON_HOLD', false, true, 'PROCESSING', 1],
    ['pending payment, paid while the case held it', 'PENDING_PAYMENT', false, false, 'PROCESSING', 1],
    ['on hold, paid before the case opened', 'ON_HOLD', true, true, 'PROCESSING', 1],
    ['on hold without the record, paid before the case opened', 'ON_HOLD', true, false, 'ON_HOLD', 0],
  ] as const) {
    await withCaseRefunds(one, async (w) => {
      await withConfirmationsOn(w, async (enabledAt) => {
        const where = { id: w.s.orderId }
        await w.db.salesOrder.update({
          where,
          data: {
            status: start, paidAt: paidFirst ? new Date() : null, invoiceNumber: null, customerEmail: 'buyer@example.test',
            externalCreatedAt: new Date(enabledAt.getTime() + 60_000), confirmationOnReleasePendingAt: new Date(), holdAwaitsPaymentSince: evidence ? new Date() : null,
          },
        })
        await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
        await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: `mail-${randomUUID()}` } })
        const queuedNow = () => w.db.emailOutbox.count({ where: { referenceType: 'SalesOrder', referenceId: w.s.orderId } })
        try {
          const caseId = await w.open('CANCEL', 2)
          if (!paidFirst) await w.db.salesOrder.update({ where, data: { paidAt: new Date() } })
          await endCase(w, caseId)
          assert.equal((await theOrder(w)).status, ends, label)
          assert.equal(await queuedNow(), queued, label)
          assert.equal((await warnings(w, 'return_hold_left_on_hold')).length, ends === 'ON_HOLD' ? 1 : 0, label)
          if (queued) {
            const emails = await import('@/lib/storefront-customer-email')
            const releasedAt = new Date()
            await emails.queueStorefrontConfirmationIfEligible(w.s.orderId, { releasedAt })
            await emails.releaseStorefrontConfirmationOnPaid(w.s.orderId, { releasedAt })
            assert.equal(await queuedNow(), 1, `${label}: still one`)
          }
        } finally {
          await w.db.emailOutbox.deleteMany({ where: { referenceType: 'SalesOrder', referenceId: w.s.orderId } })
          await w.db.shoppingOrderLink.deleteMany({ where: { orderId: w.s.orderId } })
        }
      })
    })
  }
})

test('the confirmation\'s age runs from the release, and nothing is confirmed when everything was refunded', { skip }, async () => {
  for (const [label, units, queued] of [['paid days before the release', 2, 1], ['every unit cancelled', 5, 0]] as const) {
    await withCaseRefunds(one, async (w) => {
      await withConfirmationsOn(w, async () => {
        const longAgo = new Date(Date.now() - 10 * 86_400_000)
        await w.db.setting.update({ where: { key: 'storefront_customer_email_enabled_at' }, data: { value: longAgo.toISOString() } })
        const where = { id: w.s.orderId }
        await w.db.salesOrder.update({
          where,
          data: {
            status: 'PENDING_PAYMENT', paidAt: null, invoiceNumber: null, customerEmail: 'buyer@example.test',
            externalCreatedAt: new Date(longAgo.getTime() + 60_000), confirmationOnReleasePendingAt: new Date(), holdAwaitsPaymentSince: null,
          },
        })
        await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
        await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: `mail-${randomUUID()}` } })
        try {
          const caseId = await w.open('CANCEL', units)
          await w.db.salesOrder.update({ where, data: { paidAt: new Date(Date.now() - 5 * 86_400_000) } })
          if (units === 5) await w.request(caseId)
          else await endCase(w, caseId)
          assert.equal((await theOrder(w)).returnHoldAt, null, label)
          assert.equal(await w.db.emailOutbox.count({ where: { referenceType: 'SalesOrder', referenceId: w.s.orderId } }), queued, label)
          assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where })).confirmationOnReleasePendingAt, null, label)
        } finally {
          await w.db.emailOutbox.deleteMany({ where: { referenceType: 'SalesOrder', referenceId: w.s.orderId } })
          await w.db.shoppingOrderLink.deleteMany({ where: { orderId: w.s.orderId } })
        }
      })
    })
  }
})

test('a release by a case does not count as a payment reported by the shop', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await withConfirmationsOn(w, async (enabledAt) => {
      const where = { id: w.s.orderId }
      await w.db.salesOrder.update({
        where,
        data: {
          status: 'PENDING_PAYMENT', paidAt: null, invoiceNumber: null, customerEmail: 'buyer@example.test',
          externalCreatedAt: new Date(enabledAt.getTime() - 3_600_000), confirmationOnReleasePendingAt: new Date(), holdAwaitsPaymentSince: null,
        },
      })
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
      await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: `mail-${randomUUID()}` } })
      const caseId = await w.open('CANCEL', 2)
      await w.db.salesOrder.update({ where, data: { paidAt: new Date() } })
      await endCase(w, caseId)
      const [refused] = await w.db.activityLog.findMany({ where: { entityId: w.s.orderId, action: 'storefront_confirmation_not_sent_on_release' } })
      await w.db.shoppingOrderLink.deleteMany({ where: { orderId: w.s.orderId } })
      assert.deepEqual(refused?.metadata, { reason: 'before_switch_on', paidObserved: false })
    })
  })
})
