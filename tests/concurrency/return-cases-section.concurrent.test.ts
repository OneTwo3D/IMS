import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import type { ReturnCaseKind, ReturnCaseOutcome, ReturnCaseSource, ReturnCaseStage } from '@/app/generated/prisma/client'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * The RMA section on a real database: the list's filters and counts, late in the database against late in code, paging,
 * the number of queries, an erased customer, the server actions' permissions and switch, and two people approving at once.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

const session = { user: { id: 'test-user', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: (() => {
    const need = async (permission?: string) => {
      const { hasPermission } = await import('@/lib/permissions')
      if (permission && !hasPermission(session.user.role, permission as never)) throw new Error(`Forbidden: ${permission}`)
      return session
    }
    return { requirePermission: need, requireFreshPermission: need, requireInternalUser: async () => session, requireRole: async () => session, requireAuth: async () => session }
  })(),
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {}, scheduleShoppingOrderStatusPush: async () => null } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

test('the RMA section', { skip: !RUN }, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const actions = await import('@/app/actions/return-cases')
  const { createSalesOrder } = await import('@/app/actions/sales')
  const service = await import('@/lib/domain/returns/service')
  const { approvalFormLines, approvalPayload } = await import('@/lib/domain/returns/approval-form')
  const { listReturnCases, listReturnCasesOf, parseReturnCaseFilters, returnCaseContext, caseWorkFacts } = await import('@/lib/domain/returns/list')
  const { returnCaseLateReasons, STAGES_OF_WHO, OPEN_STAGES } = await import('@/lib/domain/returns/next-step')
  const { eraseOrdersPersonalDataInTx } = await import('@/lib/domain/erasure/erase-personal-data')
  const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
  const tag = uid()
  const now = new Date()
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000)

  const leftover = await db.setting.findMany({ where: { OR: [{ key: { startsWith: 'xero_' } }, { key: { startsWith: 'return_case' } }, { key: 'plugin_xero_enabled' }] } })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((row) => row.key) } } })
  await db.setting.create({ data: { key: RETURN_CASES_SWITCH_KEY, value: 'true' } })
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'test-user@example.invalid', name: 'test user', passwordHash: 'x' }, update: {} })
  const rate = await db.taxRate.create({ data: { name: `ZQRS Std 20 ${tag}`, rate: '0.2', usedFor: 'SALES', taxCategory: 'STANDARD', accountingTaxType: 'OUTPUT2', active: true }, select: { id: true, name: true } })
  const warehouse = await db.warehouse.create({ data: { code: `RS${tag.slice(0, 8)}`, name: `Return section ${tag}`, active: true, availableForSale: true, syncToStore: true }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `RS-widget-${tag}`, name: 'widget', type: 'SIMPLE', taxCategory: 'STANDARD', oversellAllowed: false }, select: { id: true, sku: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 500 } })
  const reason = await db.returnReason.create({ data: { name: `Faulty ${tag}` }, select: { id: true } })
  const orderIds: string[] = []

  t.after(async () => {
    await db.returnCaseEvent.deleteMany({ where: { returnCase: { orderId: { in: orderIds } } } })
    await db.returnCase.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.returnReason.deleteMany({ where: { id: reason.id } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: orderIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: warehouse.id } })
    await db.product.deleteMany({ where: { id: product.id } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: rate.id } })
    await db.setting.deleteMany({ where: { key: { in: [RETURN_CASES_SWITCH_KEY, ...leftover.map((row) => row.key)] } } })
    for (const row of leftover) await db.setting.create({ data: { key: row.key, value: row.value } })
    await db.user.deleteMany({ where: { id: 'test-user' } })
    await db.$disconnect()
  })

  const createOrder = async (customerName: string, qty = 5) => {
    const result = await createSalesOrder({
      customerName, customerEmail: `${customerName.replace(/\W+/g, '.').toLowerCase()}@example.test`,
      billingAddress: { line1: '1 Bill St', country: 'GB' }, shippingAddress: { line1: '2 Ship St', country: 'GB' },
      currency: 'GBP', shipFromWarehouseId: warehouse.id, taxRateName: rate.name, taxRateValue: 0.2, pricesIncludeVat: false, shippingForeign: 5, isDraft: false,
      lines: [{ productId: product.id, sku: product.sku, description: 'Item', qty, unitPriceForeign: 10 }],
    } as never)
    assert.equal(result.success, true, result.error)
    orderIds.push(result.order!.id)
    const line = await db.salesOrderLine.findFirstOrThrow({ where: { orderId: result.order!.id }, select: { id: true } })
    return { id: result.order!.id, lineId: line.id }
  }

  // Cases written straight to the tables, so every combination of the stored facts exists.
  const name = `Listed Person ${tag}`
  const listed = await createOrder(name)
  const stages: ReturnCaseStage[] = ['TO_DECIDE', 'STOPPING', 'WAITING_GOODS', 'REFUND_DUE', 'CLOSED']
  const kinds: ReturnCaseKind[] = ['RETURN', 'WITHDRAWAL', 'REFUND_ONLY']
  const sources: ReturnCaseSource[] = ['SUPPORT', 'WEBSHOP']
  const received = [ago(1), ago(1), ago(10), ago(45)]
  for (let index = 0; index < 60; index++) {
    const stage = stages[index % 5]!
    const receivedAt = received[Math.floor(index / 5) % 4]!
    const decidedAt = stage === 'TO_DECIDE' ? null : index % 3 === 0 ? ago(40) : ago(2)
    await db.returnCase.create({
      data: {
        number: `RMA-${tag}-${String(index).padStart(2, '0')}`, orderId: listed.id, stage, kind: kinds[index % 3]!, source: sources[Math.floor(index / 7) % 2]!,
        outcome: stage === 'CLOSED' ? ('NO_REFUND' as ReturnCaseOutcome) : null, receivedAt, decidedAt,
        refundDueAt: index % 4 === 0 ? ago(3) : index % 4 === 1 ? ago(-3) : null,
        idempotencyKey: randomUUID(), requestFingerprint: '',
        lines: { create: [{ salesOrderLineId: listed.lineId, requestedQty: 1, ...(index % 2 === 0 ? { reasonId: reason.id } : {}), ...(decidedAt ? { approvedQty: 1, route: 'RETURN' as const } : {}) }] },
      },
    })
  }
  const context = await returnCaseContext(db, new Date(), 'Europe/London')
  const stored = await db.returnCase.findMany({
    where: { orderId: listed.id },
    include: { lines: true, refunds: true },
    orderBy: [{ receivedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  })
  const isLate = (row: (typeof stored)[number]) => returnCaseLateReasons(caseWorkFacts(row), context.cutoffs, context.limits).length > 0

  const allPages = async (params: Record<string, string>, pageSize: number) => {
    const filters = parseReturnCaseFilters(params)
    const first = await listReturnCases(db, filters, context, pageSize)
    const ids = first.rows.map((row) => row.id)
    for (let page = 2; page <= first.totalPages; page++) ids.push(...(await listReturnCases(db, { ...filters, page }, context, pageSize)).rows.map((row) => row.id))
    return { ...first, ids }
  }

  await t.test('rows and counts agree with the stored facts for every filter combination', async () => {
    const views: Array<Record<string, string>> = [{}, { tab: 'closed' }, { tab: 'all' }, { late: '1' }, ...OPEN_STAGES.map((stage) => ({ stage }))]
    let checked = 0
    for (const view of views) {
      for (const kind of ['', 'WITHDRAWAL']) for (const source of ['', 'WEBSHOP']) for (const reasonId of ['', reason.id]) for (const by of ['', 'warehouse', 'support']) {
        const params: Record<string, string> = { ...view, q: name, ...(kind ? { kind } : {}), ...(source ? { source } : {}), ...(reasonId ? { reason: reasonId } : {}), ...(by ? { by } : {}) }
        const base = stored.filter((row) => (!kind || row.kind === kind) && (!source || row.source === source)
          && (!reasonId || row.lines.some((line) => line.reasonId === reasonId)) && (!by || STAGES_OF_WHO[by as 'support'].includes(row.stage)))
        const open = base.filter((row) => row.stage !== 'CLOSED')
        const closed = base.filter((row) => row.stage === 'CLOSED')
        const lateFirst = (rows: typeof base) => [...rows.filter(isLate), ...rows.filter((row) => !isLate(row))]
        const expected = view.late ? open.filter(isLate) : view.stage ? lateFirst(open.filter((row) => row.stage === view.stage))
          : view.tab === 'closed' ? closed : view.tab === 'all' ? [...lateFirst(open), ...closed] : lateFirst(open)
        const result = await allPages(params, 25)
        const label = JSON.stringify(params)
        assert.deepEqual(result.ids, expected.map((row) => row.id), label)
        assert.equal(result.total, expected.length, label)
        assert.equal(result.counts.open, open.length, label)
        assert.equal(result.counts.closed, closed.length, label)
        assert.equal(result.counts.late, open.filter(isLate).length, label)
        for (const stage of OPEN_STAGES) assert.equal(result.counts.stages[stage], open.filter((row) => row.stage === stage).length, label)
        checked++
      }
    }
    assert.equal(checked, views.length * 24)
    assert.ok(stored.filter(isLate).length > 5 && stored.filter((row) => row.stage !== 'CLOSED' && !isLate(row)).length > 5, 'both late and not late exist')
  })

  await t.test('paging over equal dates has no gap and no double, late first across pages', async () => {
    const whole = await allPages({ tab: 'all', q: name }, 100)
    for (const size of [1, 7, 11]) assert.deepEqual((await allPages({ tab: 'all', q: name }, size)).ids, whole.ids, `page size ${size}`)
    assert.equal(new Set(whole.ids).size, 60)
  })

  await t.test('search by RMA number, order, SKU and dates', async () => {
    const count = async (params: Record<string, string>) => (await listReturnCases(db, parseReturnCaseFilters({ tab: 'all', ...params }), context)).total
    assert.equal(await count({ q: `rma-${tag}-07` }), 1)
    assert.equal(await count({ q: product.sku.toLowerCase() }), 60)
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: listed.id }, select: { orderNumber: true } })
    assert.equal(await count({ q: order.orderNumber! }), 60)
    assert.equal(await count({ q: `nobody ${tag}` }), 0)
    const day = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(date)
    assert.equal(await count({ q: name, from: day(ago(10)), to: day(ago(10)) }), stored.filter((row) => day(row.receivedAt) === day(ago(10))).length)
  })

  await t.test('the number of queries does not grow with the number of rows', async () => {
    let queries = 0
    const counted = db.$extends({ query: { $allModels: { $allOperations: ({ args, query }) => { queries++; return query(args) } } } })
    const measure = async (size: number) => {
      queries = 0
      // One range of the list (late only), so both sizes read it once.
      const result = await listReturnCases(counted as never, parseReturnCaseFilters({ late: '1', q: name }), context, size)
      return { queries, rows: result.rows.length }
    }
    const few = await measure(2)
    const many = await measure(48)
    assert.ok(many.rows > 10, `${many.rows}`)
    assert.equal(many.queries, few.queries, `${few.queries} queries for ${few.rows} rows, ${many.queries} for ${many.rows}`)
  })

  await t.test('a closed case shows nothing to pay, or what was refunded, and keeps the request', async () => {
    const order = await createOrder(`Closed Money ${tag}`)
    const outcomes: ReturnCaseOutcome[] = ['WITHDRAWN_BY_CUSTOMER', 'REJECTED', 'NOT_CHARGED', 'NO_REFUND', 'REPLACED', 'REFUNDED']
    const ids = new Map<ReturnCaseOutcome, string>()
    for (const outcome of outcomes) {
      const rejected = outcome === 'REJECTED'
      const made = await db.returnCase.create({
        data: {
          number: `RMA-${tag}-${outcome}`, orderId: order.id, stage: 'CLOSED', outcome, kind: 'RETURN', source: 'SUPPORT', receivedAt: ago(2), closedAt: ago(1),
          decidedAt: outcome === 'WITHDRAWN_BY_CUSTOMER' ? null : ago(1), rejectedAt: rejected ? ago(1) : null, withdrawnAt: outcome === 'WITHDRAWN_BY_CUSTOMER' ? ago(1) : null,
          idempotencyKey: randomUUID(), requestFingerprint: '',
          lines: { create: [{ salesOrderLineId: order.lineId, requestedQty: 1, ...(outcome === 'WITHDRAWN_BY_CUSTOMER' || rejected ? {} : { approvedQty: 1, route: 'RETURN' as const }) }] },
          amounts: { create: [{ kind: 'GOODWILL', agreedNet: 5 }] },
        },
        select: { id: true },
      })
      ids.set(outcome, made.id)
    }
    await db.salesOrderRefund.create({ data: { orderId: order.id, returnCaseId: ids.get('REFUNDED')!, totalForeign: 10, totalBase: 10, totalsBasis: 'NET', statedGrossForeign: 12 } })
    try {
      const rows = (await actions.getReturnCasesOf({ orderId: order.id })).cases
      for (const outcome of outcomes) {
        const id = ids.get(outcome)!
        const row = rows.find((entry) => entry.id === id)!
        const page = (await actions.getReturnCasePage(id))!.case
        const expected = outcome === 'REFUNDED' ? ['refunded', '12.00'] : ['nothing', null]
        assert.deepEqual([row.amountKind, row.amount], expected, `list: ${outcome}`)
        assert.deepEqual([page.shown.kind, page.shown.amount], expected, `case page: ${outcome}`)
        // The request itself stays visible: 1 unit at 10 and 5 of goodwill, both with VAT.
        assert.equal(page.total, '18.00', `requested: ${outcome}`)
        assert.equal(page.items[0]!.asked, 1)
        assert.equal(page.items[0]!.amount, '12.00', outcome)
        assert.equal(page.amounts[0]!.amount, '6.00', outcome)
      }
    } finally {
      await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } })
    }
  })

  await t.test('old closed cases never push an open one off the order and customer cards', async () => {
    const order = await createOrder(`Card Person ${tag}`)
    const add = async (label: string, stage: ReturnCaseStage, days: number) => (await db.returnCase.create({
      data: { number: `RMA-${tag}-card-${label}`, orderId: order.id, stage, outcome: stage === 'CLOSED' ? 'NO_REFUND' : null, kind: 'RETURN', source: 'SUPPORT', receivedAt: ago(days), idempotencyKey: randomUUID(), requestFingerprint: '' },
      select: { id: true },
    })).id
    const oldClosed = [await add('c1', 'CLOSED', 90), await add('c2', 'CLOSED', 80), await add('c3', 'CLOSED', 70)]
    const openOlder = await add('o1', 'TO_DECIDE', 5)
    const openNewer = await add('o2', 'STOPPING', 1)
    const context = await returnCaseContext(db, new Date(), 'Europe/London')
    const card = await listReturnCasesOf(db, { orderId: order.id }, context, 3)
    assert.deepEqual(card.rows.map((row) => row.id), [openNewer, openOlder, oldClosed[2]])
    assert.equal(card.total, 5)
    assert.equal((await actions.getReturnCasesOf({ orderId: order.id })).total, 5)
  })

  await t.test('a quote cannot have a case, and every real order can', async () => {
    const order = await createOrder(`Quote Person ${tag}`)
    const number = (await db.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { orderNumber: true } })).orderNumber!
    const request = () => ({ orderId: order.id, kind: 'RETURN' as const, requestKey: randomUUID(), lines: [{ salesOrderLineId: order.lineId, qty: '1' }], amounts: [] })
    await db.salesOrder.update({ where: { id: order.id }, data: { isQuote: true, status: 'DRAFT' } })
    const refused = await actions.openReturnCaseAction(request())
    assert.ok(!refused.success && refused.code === 'quote_order' && /this is a quote/i.test(refused.error), JSON.stringify(refused))
    await assert.rejects(
      service.openReturnCase({ orderId: order.id, kind: 'WITHDRAWAL', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: order.lineId, qty: 1 }], actorId: null } as never, 'SHOP_WITHDRAWAL', new Date()),
      (error: { code?: string }) => error.code === 'quote_order',
    )
    assert.equal(await db.returnCase.count({ where: { orderId: order.id } }), 0)
    assert.equal(await actions.getNewReturnCaseOrder(order.id), null)
    assert.deepEqual(await actions.searchOrdersForReturn(number), [])
    assert.equal((await actions.getReturnCasesOf({ orderId: order.id })).canOpen, false)
    for (const status of ['DRAFT', 'PENDING_PAYMENT', 'CANCELLED'] as const) {
      await db.salesOrder.update({ where: { id: order.id }, data: { isQuote: false, status } })
      assert.ok(await actions.getNewReturnCaseOrder(order.id), status)
      assert.equal((await actions.searchOrdersForReturn(number)).length, 1, status)
      assert.equal((await actions.getReturnCasesOf({ orderId: order.id })).canOpen, true, status)
    }
    await db.salesOrder.update({ where: { id: order.id }, data: { status: 'PENDING_PAYMENT' } })
    const opened = await actions.openReturnCaseAction(request())
    assert.ok(opened.success, JSON.stringify(opened))
  })

  await t.test('units asked to be stopped that have shipped since are approved as a return', async () => {
    const order = await createOrder(`Shipped Since ${tag}`, 2)
    const opened = await service.openReturnCase({ orderId: order.id, kind: 'RETURN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: order.lineId, qty: 2, requestedRoute: 'CANCEL' }], actorId: null } as never, 'SUPPORT', new Date())
    await db.shipment.create({ data: { orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(), lines: { create: [{ lineId: order.lineId, productId: product.id, qty: 2 }] } } })
    try {
      const page = (await actions.getReturnCasePage(opened.id))!.case
      assert.equal(page.items[0]!.wanted, 'CANCEL')
      const lines = approvalFormLines(page.items, page.approval, {})
      assert.match(lines[0]!.note!, /Asked for: do not send/)
      const payload = approvalPayload(lines)
      assert.ok(payload.ok)
      // No route sent at all falls back to the request and is refused. (`route: null` sets the request aside.)
      const unsent = await actions.approveReturnCaseAction(opened.id, { lines: payload.lines.map(({ caseLineId, approvedQty }) => ({ caseLineId, approvedQty })) })
      assert.ok(!unsent.success, JSON.stringify(unsent))
      const approved = await actions.approveReturnCaseAction(opened.id, { lines: payload.lines })
      assert.ok(approved.success, JSON.stringify(approved))
      assert.equal((await db.returnCaseLine.findFirstOrThrow({ where: { caseId: opened.id }, select: { route: true } })).route, 'RETURN')
    } finally {
      await db.shipmentLine.deleteMany({ where: { shipment: { orderId: order.id } } })
      await db.shipment.deleteMany({ where: { orderId: order.id } })
    }
  })

  await t.test('two people approving one case: one wins, the other is told plainly', async () => {
    const order = await createOrder(`Twice Approved ${tag}`, 1)
    const opened = await actions.openReturnCaseAction({ orderId: order.id, kind: 'RETURN', requestKey: randomUUID(), lines: [{ salesOrderLineId: order.lineId, qty: '1' }], amounts: [], staffNote: 'staff only zz' })
    assert.ok(opened.success, JSON.stringify(opened))
    const page = await actions.getReturnCasePage(opened.caseId)
    const input = { lines: [{ caseLineId: page!.case.items[0]!.caseLineId, approvedQty: '1', route: null }] }
    const results = await Promise.all([actions.approveReturnCaseAction(opened.caseId, input), actions.approveReturnCaseAction(opened.caseId, input)])
    assert.equal(results.filter((result) => result.success).length, 1, JSON.stringify(results))
    const lost = results.find((result) => !result.success)!
    assert.ok(!lost.success && /Someone else has decided this case/.test(lost.error), JSON.stringify(lost))
  })

  await t.test('a repeated request key opens one case', async () => {
    const order = await createOrder(`Double Click ${tag}`)
    const request = { orderId: order.id, kind: 'RETURN' as const, requestKey: randomUUID(), lines: [{ salesOrderLineId: order.lineId, qty: '1' }], amounts: [] }
    const [one, two] = await Promise.all([actions.openReturnCaseAction(request), actions.openReturnCaseAction(request)])
    assert.ok(one.success && two.success && one.caseId === two.caseId, JSON.stringify([one, two]))
    assert.equal(await db.returnCase.count({ where: { orderId: order.id } }), 1)
  })

  await t.test('permissions, the switch, and what the customer text never carries', async () => {
    const order = await createOrder(`Permission Person ${tag}`)
    const request = () => ({ orderId: order.id, kind: 'RETURN' as const, requestKey: randomUUID(), lines: [{ salesOrderLineId: order.lineId, qty: '1' }], amounts: [], staffNote: 'secret staff words' })
    const opened = await actions.openReturnCaseAction(request())
    assert.ok(opened.success, JSON.stringify(opened))
    for (const role of ['READONLY', 'FINANCE']) {
      session.user.role = role
      await assert.rejects(actions.openReturnCaseAction(request()), /Forbidden: sales\.process/, role)
      await assert.rejects(actions.rejectReturnCaseAction(opened.caseId, { reason: 'x' }), /Forbidden/, role)
      await assert.rejects(actions.withdrawReturnCaseAction(opened.caseId), /Forbidden/, role)
      await assert.rejects(actions.setReturnCaseAmountsAction(opened.caseId, { amounts: [] }), /Forbidden/, `${role}: not approved yet`)
      assert.ok((await actions.getReturnCasePage(opened.caseId))?.case, `${role} may read`)
    }
    session.user.role = 'ADMIN'
    const rejected = await actions.rejectReturnCaseAction(opened.caseId, { reason: 'private refusal words' })
    assert.ok(rejected.success, JSON.stringify(rejected))
    const page = (await actions.getReturnCasePage(opened.caseId))!.case
    assert.doesNotMatch(JSON.stringify(page.customerText), /secret staff words|private refusal words/)
    assert.match(page.staffNote ?? '', /private refusal words/)

    await db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'false' } })
    try {
      const before = await db.returnCase.count({ where: { orderId: order.id } })
      for (const result of [await actions.openReturnCaseAction(request()), await actions.saveReturnCaseStaffNoteAction(opened.caseId, { note: 'x' }), await actions.withdrawReturnCaseAction(opened.caseId)]) {
        assert.ok(!result.success && result.code === 'switched_off', JSON.stringify(result))
      }
      assert.equal(await db.returnCase.count({ where: { orderId: order.id } }), before)
      assert.deepEqual(await actions.getReturnCaseList({}), { enabled: false })
      assert.equal(await actions.getReturnCaseSummary(), null)
      assert.equal(await actions.getNewReturnCaseOrder(order.id), null)
      assert.equal((await actions.getReturnCasePage(opened.caseId))!.enabled, false, 'an existing case stays readable')
      const card = await actions.getReturnCasesOf({ orderId: order.id })
      assert.deepEqual([card.cases.length, card.canOpen], [1, false])
    } finally {
      await db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'true' } })
    }
  })

  await t.test('after erasure the list and the case still open and the old name finds nothing', async () => {
    await db.$transaction((tx) => eraseOrdersPersonalDataInTx(tx, [listed.id], new Date()))
    const byName = await listReturnCases(db, parseReturnCaseFilters({ tab: 'all', q: name }), context)
    assert.equal(byName.total, 0)
    const bySku = await listReturnCases(db, parseReturnCaseFilters({ tab: 'all', q: product.sku }), context, 100)
    const mine = bySku.rows.filter((row) => row.orderId === listed.id)
    assert.equal(mine.length, 60)
    assert.ok(!JSON.stringify(mine).includes(name))
    assert.ok((await actions.getReturnCasePage(mine[0]!.id))?.case)
  })
})
