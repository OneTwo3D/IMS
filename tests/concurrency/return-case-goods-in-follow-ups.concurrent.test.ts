import './scratch-database-setup'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

import { stockActor, withWorld, type World, type WorldOptions } from './return-case-goods-in-fixtures'

/**
 * Booking returned goods in, the corners: what a person is told to post by hand (and for how much), what the nightly
 * batch does with a booking whose entry was claimed, what the page calls a fault, goods that arrive after "never
 * arrived", and a shipment journal that has to be built again.
 */

const session = { user: { id: 'goods-follow-ups-user', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: (() => {
    const need = async () => session
    return { requirePermission: need, requireFreshPermission: need, requireInternalUser: need, requireRole: need, requireAuth: need }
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

const five: WorldOptions = { lines: [5], layers: [{ wh: 'A', qty: 5, cost: 4 }] }
const world = (name: string, options: WorldOptions, body: (w: World) => Promise<void>) =>
  test(name, { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1', timeout: 300_000 }, async () => {
    const { db } = await import('@/lib/db')
    leftBehind = (await db.accountingSyncLog.findMany({ select: { id: true } })).map((row) => row.id)
    await withWorld(options, async (w) => {
      await w.db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'goods-follow-ups@example.invalid', name: 'goods follow ups', passwordHash: 'x' }, update: {} })
      await body(w)
    })
  })

const invoice = (w: World, id: string | null) => w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: id } })
/** Ships before there is an invoice, so no batch has costed what is booked in next. */
const shipUninvoiced = async (w: World, units?: number[]) => { await invoice(w, null); await w.ship(units) }
const undo = (w: World, receiptId: string) => w.goodsIn.reverseReturnReceipt({ receiptId, requestId: randomUUID(), actor: stockActor })
const view = async (w: World) => (await (await import('@/lib/domain/returns/goods-in-view')).readCaseGoodsIn(w.db as never, w.caseId))!
const marking = () => import('@/lib/domain/accounting/posting-mark-handled')
const refusals = async (w: World) => w.db.accountingPostingRefusal.findMany({ where: { referenceId: { in: await w.receiptIds() } }, orderBy: [{ referenceType: 'asc' }, { scope: 'asc' }] })
const uncosted = async (w: World) => (await refusals(w)).find((row) => row.referenceType === 'ReturnCaseReceipt' && row.scope === 'not-yet-costed')!
const claim = async (w: World, id: string) => {
  const { claimPostingForHandPosting } = await marking()
  const claimed = await w.db.$transaction((tx) => claimPostingForHandPosting(tx as never, { id, userId: session.user.id }))
  assert.equal(claimed.ok, true, JSON.stringify(claimed))
}
const release = async (w: World, id: string) => {
  const { releasePostingHandPostClaim } = await marking()
  const released = await w.db.$transaction((tx) => releasePostingHandPostClaim(tx as never, { id }))
  assert.equal(released.ok, true, JSON.stringify(released))
}
const batchCredits = async (w: World) => (await w.db.returnCaseReceipt.findMany({ where: { id: { in: await w.receiptIds() } } }))
  .map((row) => (row.unitCosts as { batchCredit?: Record<string, string> }).batchCredit ?? null)
/** The posting a person is asked to make by hand after a booking was taken back, as the activity log names it. */
const handReminder = async (w: World, receiptId: string) => (await w.db.activityLog.findMany({ where: { entityId: receiptId, action: 'return_case_goods_in_undo_journal_not_queued' } }))
  .map((row) => row.description).join(' ')
/** Entries other test files left behind: CI runs them all in one database. Read before each test here builds anything. */
let leftBehind: string[] = []
/** DR - CR per account over what this test has sent. */
const sent = async (w: World) => {
  const rows = await w.db.accountingSyncLog.findMany({ where: { status: 'SYNCED', id: { notIn: leftBehind } } })
  const lines = rows.flatMap((row) => ((row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> } | null)?.lines ?? []))
  const net = (code: string) => Math.round(lines.filter((line) => line.accountCode === code).reduce((sum, line) => sum + (line.debit ?? 0) - (line.credit ?? 0), 0) * 100) / 100
  return { inventory: net('1200'), allocated: net('1210'), cogs: net('5000') }
}

world('taking back a claimed booking no batch had costed names the uncosted amount to post', five, async (w) => {
  await shipUninvoiced(w)
  const [booking] = await w.book(0, 2)
  await claim(w, (await uncosted(w)).id)
  assert.equal((await undo(w, booking!.receiptId)).posting, 'owed')
  assert.match(await handReminder(w, booking!.receiptId), /journal taking back the COGS reversal of 8\.00 /)
})

world('a part-costed booking names only the claimed part, and claiming that reminder leaves the mirror journal alone', five, async (w) => {
  await shipUninvoiced(w, [3])
  await w.ship([2])
  const [first] = await w.db.shipment.findMany({ where: { orderId: w.s.orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  await w.db.shipment.update({ where: { id: first!.id }, data: { cogsRelievedFromInventoryAt: new Date(), shipmentJournalDate: new Date() } })
  const [booking] = await w.book(0, 5) // 12 costed at once, 8 left to the batch
  await w.post()
  await claim(w, (await uncosted(w)).id)
  await undo(w, booking!.receiptId)
  assert.match(await handReminder(w, booking!.receiptId), /journal taking back the COGS reversal of 8\.00 /)
  const mirror = () => w.db.accountingSyncLog.findMany({ where: { referenceType: 'ReturnCaseReceiptReversal', referenceId: booking!.receiptId } })
  assert.deepEqual((await mirror()).map((row) => row.status), ['PENDING'])
  const reminder = (await refusals(w)).find((row) => row.referenceType === 'ReturnCaseReceiptReversal' && row.resolvedAt === null)!
  await claim(w, reminder.id)
  assert.deepEqual((await mirror()).map((row) => row.status), ['PENDING'])
})

world('a booking waiting for the invoice is not a fault: the nightly batch does it', five, async (w) => {
  await shipUninvoiced(w)
  await w.book(0, 2)
  const before = await view(w)
  assert.deepEqual(before.problems, [])
  assert.equal(before.scheduled.length, 1)
  assert.match(before.scheduled[0]!.text, /will be made by the nightly batch once the order is invoiced/)
  await claim(w, (await uncosted(w)).id)
  const claimed = await view(w)
  assert.deepEqual(claimed.scheduled, [])
  assert.equal(claimed.problems.length, 1)
  await release(w, (await uncosted(w)).id)
  await invoice(w, 'INV-1')
  await w.batch()
  const done = await view(w)
  assert.deepEqual([done.problems, done.scheduled], [[], []])
  assert.equal(Object.values((await batchCredits(w))[0]!).reduce((sum, value) => sum + Number(value), 0), 8)
})

world('a batch that journals the shipment while the entry is claimed leaves it to be posted by hand, and says so', five, async (w) => {
  await shipUninvoiced(w)
  await w.book(0, 2)
  const id = (await uncosted(w)).id
  await claim(w, id)
  await invoice(w, 'INV-1')
  await w.batch()
  await release(w, id)
  await w.batch()
  assert.deepEqual(await batchCredits(w), [null])
  const row = await uncosted(w)
  assert.equal(row.resolvedAt, null)
  assert.match(row.remedy!, /will not credit/)
  assert.match(row.remedy!, /Post DR Inventory \/ CR Cost of goods sold by hand/)
  assert.doesNotMatch(row.remedy!, /batch credits this itself/)
  const page = await view(w)
  assert.deepEqual(page.scheduled, [])
  assert.match(page.problems.map((entry) => entry.text).join(' '), /will not credit/)
})

world('once the batch has passed one shipment of a claimed booking, it credits none of it', five, async (w) => {
  await shipUninvoiced(w, [3])
  await w.ship([2])
  await w.book(0, 5)
  const id = (await uncosted(w)).id
  await claim(w, id)
  const shipments = await w.db.shipment.findMany({ where: { orderId: w.s.orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  await invoice(w, 'INV-1')
  // Only the first shipment is due on this run.
  await w.db.shipment.update({ where: { id: shipments[1]!.id }, data: { shipmentJournalDate: new Date() } })
  await w.batch()
  await w.db.shipment.update({ where: { id: shipments[1]!.id }, data: { shipmentJournalDate: null } })
  await release(w, id)
  await w.batch()
  assert.ok((await w.db.shipment.findUniqueOrThrow({ where: { id: shipments[1]!.id } })).shipmentJournalBatchRef)
  assert.deepEqual(await batchCredits(w), [null])
  assert.equal((await uncosted(w)).resolvedAt, null)
})

world('goods that turn up after "never arrived": the page allows what the server accepts, and no more than was sent', { ...five, caseKind: 'none' }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.openCase('RETURN', [2])
  await w.approve()
  await w.book(0, 1)
  await w.goodsIn.markNotArrived({ caseLineId: w.caseLines[0]!, qty: 1, reason: 'lost', requestId: randomUUID(), actor: { userId: null, checkedPermission: 'sales.process' } })
  const product = (await view(w)).lines[0]!.products[0]!
  assert.equal(product.expected, 0)
  assert.equal(product.withinApproval, 1)
  const receive = (qty: number) => w.goodsIn.bookReturnGoodsIn({
    caseLineId: w.caseLines[0]!, productId: w.s.productId, qty, destination: w.warehouses.returns, requestId: randomUUID(),
    actor: { userId: null, checkedPermission: 'purchasing.receive' }, refuseOverApproved: true,
  })
  await assert.rejects(receive(2), /more than was approved/)
  assert.equal((await receive(1)).question, 'goods_after_not_arrived')
  const after = (await view(w)).lines[0]!.products[0]!
  assert.deepEqual([after.withinApproval, after.bookable], [0, 3])
  await assert.rejects(receive(4), /Only 3 of these units were sent/)
})

const rebuilt: Array<[string, { undoFirst: boolean; cancelFirst: boolean; undo: boolean }]> = [
  ['kept booking', { cancelFirst: true, undoFirst: false, undo: false }],
  ['taken back before the journal was cancelled', { cancelFirst: false, undoFirst: true, undo: true }],
  ['taken back after the journal was cancelled', { cancelFirst: true, undoFirst: true, undo: true }],
  ['taken back after the journal was rebuilt', { cancelFirst: true, undoFirst: false, undo: true }],
]
for (const [name, how] of rebuilt) {
  world(`a rebuilt shipment journal agrees with the booking: ${name}`, five, async (w) => {
    await shipUninvoiced(w)
    const [booking] = await w.book(0, 2)
    await invoice(w, 'INV-1')
    await w.rig.runDailyBatchSync()
    const cancel = () => w.db.accountingSyncLog.updateMany({ where: { type: 'DAILY_BATCH_GROUP_B' }, data: { status: 'CANCELLED', abandonedBeforeRemoteCall: true } })
    if (how.undoFirst && !how.cancelFirst) await undo(w, booking!.receiptId)
    await cancel()
    if (how.undoFirst && how.cancelFirst) await undo(w, booking!.receiptId)
    await w.rig.runDailyBatchSync()
    if (how.undo && !how.undoFirst) await undo(w, booking!.receiptId)
    await w.post()
    const rows = await w.db.accountingSyncLog.findMany({ where: { type: 'DAILY_BATCH_GROUP_B', status: 'SYNCED', id: { notIn: leftBehind } } })
    assert.equal(rows.length, 1)
    // 20 shipped; the 8 that came back are credited only while the booking stands.
    const back = how.undo ? 0 : 8
    assert.deepEqual(await sent(w), { inventory: -20 + back, allocated: 0, cogs: 20 - back })
  })
}

world('a replayed "never arrived" request writes the activity log once', { ...five, caseKind: 'none' }, async (w) => {
  const actions = await import('@/app/actions/return-cases')
  await w.batch(); await w.ship(); await w.batch()
  await w.openCase('RETURN', [2])
  await w.approve()
  const input = { caseLineId: w.caseLines[0]!, qty: '1', reason: 'lost', requestId: randomUUID() }
  const before = await w.db.activityLog.count({ where: { action: 'return_case_never_arrived' } })
  assert.equal((await actions.markNotArrivedAction(w.caseId, input)).success, true)
  assert.equal((await actions.markNotArrivedAction(w.caseId, input)).success, true)
  assert.equal(await w.db.activityLog.count({ where: { action: 'return_case_never_arrived' } }) - before, 1)
})
