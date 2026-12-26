import './scratch-database-setup'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

import { withWorld, type World, type WorldOptions } from './return-case-goods-in-fixtures'

/**
 * The server actions of the case page's goods steps, per role: the service only takes the caller's word for the permission,
 * so each action has to check it itself, and the switch too. No result carries an amount or a cost.
 */

const session = { user: { id: 'goods-actions-user', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: (() => {
    const need = async (permission?: string) => {
      const { hasPermission } = await import('@/lib/permissions')
      if (permission && !hasPermission(session.user.role, permission as never)) throw new Error(`Forbidden: ${permission}`)
      return session
    }
    const internal = () => need('internal')
    return { requirePermission: need, requireFreshPermission: need, requireInternalUser: internal, requireRole: async () => session, requireAuth: async () => session }
  })(),
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {}, scheduleShoppingOrderStatusPush: async () => null } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
test.after(async () => {
  if (!RUN) return
  const { db } = await import('@/lib/db')
  await db.user.deleteMany({ where: { id: session.user.id } })
  await db.$disconnect()
})

const world = (name: string, options: WorldOptions, body: (w: World) => Promise<void>) =>
  test(name, { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1', timeout: 300_000 }, () => withWorld(options, async (w) => {
    session.user.role = 'ADMIN'
    await w.db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'goods-actions@example.invalid', name: 'goods actions', passwordHash: 'x' }, update: {} })
    await body(w)
  }))

const WORKS = ['ADMIN', 'MANAGER', 'WAREHOUSE']
const REFUSED = ['FINANCE', 'READONLY', 'SUPPLIER']
const actions = () => import('@/app/actions/return-cases')
const five: WorldOptions = { lines: [5], layers: [{ wh: 'A', qty: 5, cost: 4 }] }
const bookInput = (w: World, qty: string, extra: Record<string, unknown> = {}) =>
  ({ caseLineId: w.caseLines[0]!, productId: w.s.productId, qty, destination: w.warehouses.returns, requestId: randomUUID(), ...extra })
const receipts = (w: World) => w.db.returnCaseReceipt.findMany({ where: { caseLine: { returnCase: { orderId: w.s.orderId } } }, orderBy: [{ bookedAt: 'asc' }, { id: 'asc' }] })

world('each goods action works for the warehouse roles and is refused for the others', five, async (w) => {
  const a = await actions()
  await w.batch(); await w.ship(); await w.batch()
  await w.approve()
  await w.db.returnCase.update({ where: { id: w.caseId }, data: { openQuestion: 'goods_after_closed' } })

  for (const role of REFUSED) {
    session.user.role = role
    await assert.rejects(a.bookReturnGoodsInAction(w.caseId, bookInput(w, '1')), /Forbidden/, role)
    await assert.rejects(a.reverseReturnReceiptAction(w.caseId, { receiptId: 'none', requestId: randomUUID() }), /Forbidden/, role)
    await assert.rejects(a.markNotArrivedAction(w.caseId, { caseLineId: w.caseLines[0]!, qty: '1', reason: 'lost', requestId: randomUUID() }), /Forbidden/, role)
    await assert.rejects(a.recordProofOfSendingAction(w.caseId, { sentOn: '2026-01-05' }), /Forbidden/, role)
    await assert.rejects(a.resolveReturnCaseQuestionAction(w.caseId), /Forbidden/, role)
  }
  assert.equal((await receipts(w)).length, 0)

  for (const role of WORKS) {
    session.user.role = role
    const booked = await a.bookReturnGoodsInAction(w.caseId, bookInput(w, '1'))
    assert.deepEqual(booked, { success: true, caseId: w.caseId }, role)
    const receipt = (await receipts(w)).find((row) => row.reversedAt === null)!
    await w.post()
    assert.deepEqual(await a.reverseReturnReceiptAction(w.caseId, { receiptId: receipt.id, requestId: randomUUID() }), { success: true, caseId: w.caseId }, role)
    assert.deepEqual(await a.recordProofOfSendingAction(w.caseId, { sentOn: '2026-01-05' }), { success: true, caseId: w.caseId }, role)
    await w.db.returnCase.update({ where: { id: w.caseId }, data: { openQuestion: 'goods_after_closed' } })
    assert.deepEqual(await a.resolveReturnCaseQuestionAction(w.caseId), { success: true, caseId: w.caseId }, role)
    assert.deepEqual(await a.markNotArrivedAction(w.caseId, { caseLineId: w.caseLines[0]!, qty: '1', reason: 'lost', requestId: randomUUID() }), { success: true, caseId: w.caseId }, role)
  }
  assert.equal(Number((await w.caseRow()).lines[0]!.notArrivedQty), WORKS.length)
})

world('every goods action is refused while Returns (RMA) is switched off', five, async (w) => {
  const a = await actions()
  await w.batch(); await w.ship(); await w.batch()
  await w.approve()
  await a.bookReturnGoodsInAction(w.caseId, bookInput(w, '1'))
  const [receipt] = await receipts(w)
  const before = await w.caseRow()
  const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
  await w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'false' } })
  const results = [
    await a.bookReturnGoodsInAction(w.caseId, bookInput(w, '1')),
    await a.reverseReturnReceiptAction(w.caseId, { receiptId: receipt!.id, requestId: randomUUID() }),
    await a.markNotArrivedAction(w.caseId, { caseLineId: w.caseLines[0]!, qty: '1', reason: 'lost', requestId: randomUUID() }),
    await a.recordProofOfSendingAction(w.caseId, { sentOn: '2026-01-05' }),
    await a.resolveReturnCaseQuestionAction(w.caseId),
  ]
  for (const result of results) assert.equal(!result.success && result.code, 'switched_off', JSON.stringify(result))
  assert.equal((await receipts(w)).filter((row) => row.reversedAt === null).length, 1)
  assert.deepEqual(await w.caseRow(), before)
})

world('one press books once; more than approved and a cost of 0 have to be confirmed', { ...five, caseKind: 'none' }, async (w) => {
  const a = await actions()
  await w.batch(); await w.ship(); await w.batch()
  await w.openCase('RETURN', [2])
  await w.approve()
  session.user.role = 'WAREHOUSE'
  const input = bookInput(w, '1')
  await a.bookReturnGoodsInAction(w.caseId, input)
  assert.equal((await a.bookReturnGoodsInAction(w.caseId, input)).success, true)
  assert.equal((await receipts(w)).length, 1)
  const over = await a.bookReturnGoodsInAction(w.caseId, bookInput(w, '2'))
  assert.equal(!over.success && over.code, 'over_approved')
  assert.equal((await a.bookReturnGoodsInAction(w.caseId, bookInput(w, '2', { confirmOverApproved: true }))).success, true)
  await w.db.shipmentLine.updateMany({ where: { shipment: { orderId: w.s.orderId } }, data: { costLayerSnapshot: [] } })
  const zero = bookInput(w, '1', { unitCost: '0', confirmOverApproved: true })
  const refused = await a.bookReturnGoodsInAction(w.caseId, zero)
  assert.equal(!refused.success && refused.code, 'zero_cost_unconfirmed')
  assert.equal((await receipts(w)).length, 2)
})
