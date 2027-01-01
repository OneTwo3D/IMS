/* eslint-disable @typescript-eslint/no-explicit-any -- response and message bodies are asserted key by key */
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { jwtVerify } from 'jose'

/**
 * SCANNER PUSH NOTIFICATIONS against a real database: the producer scan, the sender and the three /push routes. Google is a
 * function in this file: every request the code would send is answered here and nothing leaves the machine. The sending key
 * is a throwaway pair made for this run. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
const SERVICE_ACCOUNT = JSON.stringify({ type: 'service_account', project_id: 'throwaway-project', private_key_id: 'k1', private_key: keys.privateKey, client_email: 'push@throwaway-project.example.test' })

type Sent = { url: string; authorization: string | null; message: any }
const google = {
  sent: [] as Sent[],
  assertions: [] as string[],
  /** Answers for messages:send, first first; when empty, 200. */
  replies: [] as Array<() => Response | Promise<Response>>,
  calls: 0,
}
const fcmError = (status: number, code: string, errorCode?: string, headers?: Record<string, string>) => () =>
  new Response(JSON.stringify({ error: { code: status, status: code, message: 'secret-detail-from-google', ...(errorCode ? { details: [{ errorCode }] } : {}) } }), { status, headers })

mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async (url: string, init: RequestInit) => {
      google.calls++
      if (url === 'https://oauth2.googleapis.com/token') {
        google.assertions.push(new URLSearchParams(init.body as string).get('assertion')!)
        return Response.json({ access_token: 'access-token', expires_in: 3600 })
      }
      assert.equal(url, 'https://fcm.googleapis.com/v1/projects/throwaway-project/messages:send')
      google.sent.push({ url, authorization: new Headers(init.headers).get('authorization'), message: JSON.parse(init.body as string).message })
      const reply = google.replies.shift()
      return reply ? reply() : Response.json({ name: 'projects/x/messages/1' })
    },
  },
})
const web = { session: null as null | { user: Record<string, unknown> } }
mock.module('@/lib/auth', { namedExports: { auth: async () => web.session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const CUSTOMER = 'Zebediah Quillfeather'
const HOUR = 60 * 60_000

test('scanner push notifications', { skip }, async (t) => {
  process.env.FCM_SERVICE_ACCOUNT_JSON = Buffer.from(SERVICE_ACCOUNT).toString('base64')
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct } = fx
  const push = await import('../../app/api/mobile/v1/push/route.ts')
  const pushTest = await import('../../app/api/mobile/v1/push/test/route.ts')
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const { runPushProducer } = await import('../../lib/mobile/push/producer.ts')
  const { runPushSender } = await import('../../lib/mobile/push/sender.ts')
  const { runMobilePushPass } = await import('../../lib/mobile/push/pass.ts')
  const actions = await import('../../app/actions/mobile-devices.ts')
  const { clearRateLimit } = await import('../../lib/security/rate-limit.ts')
  const { pushTestRateLimitKey } = await import('../../lib/mobile/push/state.ts')

  const setting = async (key: string, value: string) => db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const pushOn = (on: boolean) => setting('mobile_push_enabled', on ? 'true' : 'false')
  for (const [code, symbol] of [['GBP', '£'], ['EUR', '€']] as const) {
    await db.currency.upsert({ where: { code }, create: { code, name: code, symbol }, update: {} })
  }
  const symbol = async (code: string) => (await db.currency.findUniqueOrThrow({ where: { code } })).symbol

  let n = 0
  const mkOrder = (data: Record<string, unknown> = {}) => db.salesOrder.create({
    data: {
      orderNumber: `${run}-SO${++n}`, status: 'PROCESSING', currency: 'GBP', customerName: CUSTOMER, customerEmail: 'zq@example.test', notes: CUSTOMER,
      subtotalForeign: 100, totalForeign: '123.45', subtotalBase: 100, totalBase: '123.45', ...data,
    },
  })
  const events = (type: string, sourceKey?: string) => db.pushEvent.findMany({ where: { type, ...(sourceKey ? { sourceKey } : {}) } })
  const deliveriesFor = async (sourceKey: string, deviceId?: string) =>
    db.pushDelivery.findMany({ where: { event: { sourceKey }, ...(deviceId ? { deviceId } : {}) } })
  const put = (token: string, body: unknown) => call(push.PUT, token, { method: 'PUT', body })
  const allOn = { NEW_ORDER: true, OPEN_ACTION: true, PO_BOOKED_IN: true, RETURN_REQUEST: true }
  const reset = async () => {
    await db.pushDelivery.deleteMany({})
    google.sent.length = 0
    google.replies.length = 0
  }
  const send = () => runPushSender({})

  t.after(async () => {
    await db.pushDelivery.deleteMany({})
    await db.pushEvent.deleteMany({})
    await db.setting.deleteMany({ where: { key: { startsWith: 'mobile_push_' } } })
    await fx.restore()
  })

  const scanner = await mkDevice({ role: 'WAREHOUSE' })
  const other = await mkDevice({ role: 'ADMIN' })
  const FID = `fid-${randomUUID()}`

  await t.test('switched off: routes refuse, meta says false, nothing is recorded', async () => {
    await mkOrder()
    assert.deepEqual(await runPushProducer(), { enabled: false })
    assert.equal((await call(meta.GET, scanner.token)).body.push, false)
    for (const [route, method] of [[push.GET, 'GET'], [push.PUT, 'PUT'], [pushTest.POST, 'POST']] as const) {
      const res = await call(route, scanner.token, { method, ...(method === 'GET' ? {} : { body: {} }) })
      assert.equal(res.status, 422, method)
      assert.equal(res.body.error.code, 'refused')
    }
    assert.equal(await db.pushEvent.count(), 0)
  })

  await pushOn(true)

  await t.test('meta and state; an unknown type changes nothing; the FID is never returned', async () => {
    assert.equal((await call(meta.GET, scanner.token)).body.push, true)
    const key = process.env.FCM_SERVICE_ACCOUNT_JSON
    process.env.FCM_SERVICE_ACCOUNT_JSON = 'not json'
    assert.equal((await call(meta.GET, scanner.token)).body.push, false)
    assert.equal((await call(push.GET, scanner.token)).status, 422)
    process.env.FCM_SERVICE_ACCOUNT_JSON = key

    const before = await call(push.GET, scanner.token)
    assert.equal(before.body.registered, false)
    assert.deepEqual(before.body.types.map((x: any) => [x.id, x.on]), [['NEW_ORDER', false], ['OPEN_ACTION', false], ['PO_BOOKED_IN', false], ['RETURN_REQUEST', false]])

    const bad = await put(scanner.token, { fid: FID, on: { NEW_ORDER: true, PARCEL: true } })
    assert.equal(bad.status, 422)
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: scanner.deviceId } })).pushFid, null)
    assert.equal(await db.mobileDevicePushType.count({ where: { deviceId: scanner.deviceId } }), 0)

    const good = await put(scanner.token, { fid: FID, on: allOn })
    assert.equal(good.status, 200)
    assert.equal(good.body.registered, true)
    assert.ok(!JSON.stringify(good.body).includes(FID))
    assert.equal((await put(scanner.token, { fid: 'x'.repeat(4097) })).status, 400)
  })

  await t.test('an FID held by another device record moves here, and its queue ends', async () => {
    const shared = `fcm-shared-${randomUUID()}`
    await put(other.token, { fid: shared })
    const event = await db.pushEvent.create({ data: { type: 'NEW_ORDER', sourceKey: `${run}-moved`, title: 't', occurredAt: new Date() } })
    await db.pushDelivery.create({ data: { eventId: event.id, deviceId: other.deviceId } })
    await put(scanner.token, { fid: shared })
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: other.deviceId } })).pushFid, null)
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: scanner.deviceId } })).pushFid, shared)
    assert.equal((await deliveriesFor(`${run}-moved`))[0]!.status, 'CANCELLED')
    await put(scanner.token, { fid: FID })
    await put(other.token, { fid: `fid-other-${randomUUID()}`, on: allOn })
  })

  const old = await mkOrder()
  const oldNote = await db.notification.create({ data: { userId: null, type: 'error', title: 'Old failure', message: 'm' } })

  await t.test('the first pass after switching on records what already matches and sends nothing', async () => {
    const result = await runPushProducer()
    assert.ok(result.enabled && result.baseline)
    assert.equal((await events('NEW_ORDER', old.id))[0]!.suppressed, true)
    assert.equal((await events('OPEN_ACTION', oldNote.id))[0]!.suppressed, true)
    assert.equal(await db.pushDelivery.count({ where: { status: 'PENDING' } }), 0)
  })

  await t.test('a new order is announced once, with its value, and never again after a status round trip', async () => {
    await reset()
    const order = await mkOrder()
    const euro = await mkOrder({ currency: 'EUR', totalForeign: '89' })
    const zero = await mkOrder({ totalForeign: 0 })
    const held = await mkOrder({ status: 'ON_HOLD' })
    const draft = await mkOrder({ status: 'DRAFT' })
    const unpaid = await mkOrder({ status: 'PENDING_PAYMENT' })
    await runPushProducer()
    const [event] = await events('NEW_ORDER', order.id)
    assert.equal(event!.title, `New order ${order.orderNumber}`)
    assert.equal(event!.body, `${await symbol('GBP')}123.45`)
    assert.equal(event!.path, `/sales/${order.id}`)
    assert.equal((await events('NEW_ORDER', euro.id))[0]!.body, `89.00\u00a0${await symbol('EUR')}`)
    assert.equal((await events('NEW_ORDER', zero.id))[0]!.body, `${await symbol('GBP')}0.00`)
    for (const none of [held, draft, unpaid]) assert.equal((await events('NEW_ORDER', none.id)).length, 0)
    assert.equal((await deliveriesFor(order.id)).length, 2)

    assert.equal((await runPushProducer() as any).events, 0)
    await db.salesOrder.update({ where: { id: order.id }, data: { status: 'ON_HOLD' } })
    await runPushProducer()
    await db.salesOrder.update({ where: { id: order.id }, data: { status: 'PROCESSING' } })
    assert.equal((await runPushProducer() as any).events, 0)

    await db.salesOrder.update({ where: { id: held.id }, data: { status: 'PROCESSING' } })
    await runPushProducer()
    assert.equal((await deliveriesFor(held.id)).length, 2)
  })

  await t.test('old storefront orders and orders settled outside the IMS are recorded without sending', async () => {
    await reset()
    const eightDays = new Date(Date.now() - 8 * 24 * HOUR)
    const imported = await mkOrder({ externalCreatedAt: eightDays, externalOrderNumber: `${run}-EXT1` })
    const outside = await mkOrder({ externalCreatedAt: new Date(), outsideImsFulfilmentAt: new Date() })
    const byHand = await mkOrder({ createdAt: eightDays })
    const recent = await mkOrder({ externalCreatedAt: new Date() })
    await runPushProducer()
    assert.equal((await events('NEW_ORDER', imported.id))[0]!.suppressed, true)
    assert.equal((await events('NEW_ORDER', outside.id))[0]!.suppressed, true)
    assert.equal((await deliveriesFor(imported.id)).length + (await deliveriesFor(outside.id)).length, 0)
    assert.equal((await deliveriesFor(byHand.id)).length, 2)
    assert.equal((await deliveriesFor(recent.id)).length, 2)
  })

  await t.test('open actions follow the bell rule, and a type switched on later gets nothing older', async () => {
    await reset()
    const mine = await db.notification.create({ data: { userId: scanner.user.id, type: 'warning', title: 'Mine', message: CUSTOMER, actionUrl: '//evil.example' } })
    const theirs = await db.notification.create({ data: { userId: other.user.id, type: 'error', title: 'Theirs', message: 'm', actionUrl: '/sync' } })
    const all = await db.notification.create({ data: { userId: null, type: 'error', title: 'Everyone', message: 'm', actionUrl: '/sync?connector=x' } })
    const info = await db.notification.create({ data: { userId: null, type: 'info', title: 'News', message: 'm' } })
    const early = await db.notification.create({ data: { userId: null, type: 'error', title: 'Before the switch', message: 'm', createdAt: new Date(Date.now() - HOUR) } })
    await runPushProducer()
    assert.deepEqual((await deliveriesFor(mine.id)).map((d) => d.deviceId), [scanner.deviceId])
    assert.deepEqual((await deliveriesFor(theirs.id)).map((d) => d.deviceId), [other.deviceId])
    assert.equal((await deliveriesFor(all.id)).length, 2)
    assert.equal((await events('OPEN_ACTION', info.id)).length, 0)
    assert.equal((await deliveriesFor(early.id)).length, 0)
    assert.equal((await events('OPEN_ACTION', mine.id))[0]!.path, null)
    assert.equal((await events('OPEN_ACTION', theirs.id))[0]!.path, '/sync')
  })

  await t.test('PO booked in: part then complete, complete only, transfer and nothing-booked ignored', async () => {
    await reset()
    const warehouse = await mkWarehouse('3pl')
    const product = await mkProduct('asn')
    const supplier = await db.supplier.create({ data: { name: `${run}-supplier` } })
    const po = await db.purchaseOrder.create({ data: { reference: `PO-${run}`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: 1, subtotalForeign: 1, subtotalBase: 1, totalForeign: 1, totalBase: 1 } })
    const mkAsn = (status: 'OPEN' | 'PARTIALLY_BOOKED_IN' | 'BOOKED_IN', booked: number, sourceType: 'PURCHASE_ORDER' | 'STOCK_TRANSFER' = 'PURCHASE_ORDER', closed = status === 'BOOKED_IN') => db.wmsAsnMap.create({
      data: {
        closedAt: closed ? new Date() : null,
        connector: 'mintsoft', externalAsnId: `${run}-${randomUUID()}`, sourceType, sourceId: po.id, warehouseId: warehouse.id, status,
        lines: { create: [{ externalAsnLineId: '1', sourceType: sourceType === 'STOCK_TRANSFER' ? 'STOCK_TRANSFER_LINE' : 'PURCHASE_ORDER_LINE', sourceLineId: 'x', productId: product.id, sku: product.sku, expectedQty: 100, lastProcessedReceivedQty: booked }] },
      },
    })
    const staged = await mkAsn('PARTIALLY_BOOKED_IN', 40)
    const whole = await mkAsn('BOOKED_IN', 100)
    const transfer = await mkAsn('BOOKED_IN', 100, 'STOCK_TRANSFER')
    const empty = await mkAsn('PARTIALLY_BOOKED_IN', 0)
    // The warehouse says booked in, the receipt is not in the IMS yet; and one closed short by hand, which keeps its status.
    const unapplied = await mkAsn('BOOKED_IN', 0, 'PURCHASE_ORDER', false)
    const short = await mkAsn('PARTIALLY_BOOKED_IN', 90, 'PURCHASE_ORDER', true)
    await runPushProducer()
    const part = (await events('PO_BOOKED_IN', `${staged.id}:part`))[0]!
    assert.equal(part.title, `PO-${run}: 40 of 100 booked in`)
    assert.equal(part.path, `/purchase-orders/${po.id}`)
    assert.equal(part.po, null)
    assert.equal((await events('PO_BOOKED_IN', `${whole.id}:complete`))[0]!.title, `PO-${run}: all booked in`)
    assert.equal((await events('PO_BOOKED_IN', `${transfer.id}:complete`)).length, 0)
    assert.equal((await events('PO_BOOKED_IN', `${empty.id}:part`)).length, 0)
    assert.equal((await events('PO_BOOKED_IN')).filter((e) => e.sourceKey.startsWith(unapplied.id)).length, 0)
    assert.deepEqual((await events('PO_BOOKED_IN')).filter((e) => e.sourceKey.startsWith(short.id)).map((e) => e.title), [`PO-${run}: 90 of 100 booked in`])

    // Its receipt turns out to be a part one: the part is announced, and the rest when it is in.
    await db.wmsAsnMap.update({ where: { id: unapplied.id }, data: { status: 'PARTIALLY_BOOKED_IN' } })
    await db.wmsAsnLineMap.updateMany({ where: { asnMapId: unapplied.id }, data: { lastProcessedReceivedQty: 30 } })
    await runPushProducer()
    assert.equal((await events('PO_BOOKED_IN', `${unapplied.id}:part`))[0]!.title, `PO-${run}: 30 of 100 booked in`)
    assert.equal((await events('PO_BOOKED_IN', `${unapplied.id}:complete`)).length, 0)

    await db.wmsAsnMap.update({ where: { id: staged.id }, data: { status: 'BOOKED_IN' } })
    await runPushProducer()
    assert.equal((await events('PO_BOOKED_IN', `${staged.id}:complete`)).length, 0)
    await db.wmsAsnMap.update({ where: { id: staged.id }, data: { closedAt: new Date() } })
    await runPushProducer()
    assert.equal((await events('PO_BOOKED_IN', `${staged.id}:complete`)).length, 1)
    await db.wmsAsnMap.update({ where: { id: whole.id }, data: { status: 'PARTIALLY_BOOKED_IN' } })
    await runPushProducer()
    assert.equal((await events('PO_BOOKED_IN', `${whole.id}:part`)).length, 0)
  })

  await t.test('return request: once when submitted, not on approval, again only for another request id', async () => {
    await reset()
    const order = await mkOrder({ status: 'SHIPPED' })
    await runPushProducer()
    assert.equal((await events('RETURN_REQUEST')).filter((e) => e.sourceKey.startsWith(order.id)).length, 0)
    await db.salesOrder.update({ where: { id: order.id }, data: { withdrawalHoldGeneration: 1 } })
    await runPushProducer()
    const mine = async () => (await events('RETURN_REQUEST')).filter((e) => e.sourceKey.startsWith(order.id))
    assert.equal((await mine())[0]!.title, `Return request, order ${order.orderNumber}`)
    assert.equal((await db.pushDelivery.count({ where: { event: { type: 'RETURN_REQUEST' } } })), 2)

    await db.salesOrder.update({ where: { id: order.id }, data: { withdrawalApprovedAt: new Date(), withdrawalHoldGeneration: 2 } })
    await runPushProducer()
    assert.equal((await mine()).length, 1)
    // The id of that same request is recorded later: adopted, not announced again.
    await db.salesOrder.update({ where: { id: order.id }, data: { withdrawalRequestId: '71' } })
    await runPushProducer()
    assert.equal((await db.pushDelivery.count({ where: { event: { type: 'RETURN_REQUEST' } } })), 2)
    await db.salesOrder.update({ where: { id: order.id }, data: { withdrawalRequestId: '72' } })
    await runPushProducer()
    assert.equal((await db.pushDelivery.count({ where: { event: { type: 'RETURN_REQUEST' } } })), 4)
  })

  const queueOne = async (data: Record<string, unknown> = {}) => {
    await reset()
    const order = await mkOrder(data)
    await runPushProducer()
    await db.pushDelivery.deleteMany({ where: { deviceId: other.deviceId } })
    const [delivery] = await deliveriesFor(order.id, scanner.deviceId)
    return { order, deliveryId: delivery!.id }
  }
  const delivery = (id: string) => db.pushDelivery.findUniqueOrThrow({ where: { id } })

  await t.test('the message: data only, strings, high priority, remaining ttl, prefix, a verifiable token request, no customer text', async () => {
    await setting('mobile_push_title_prefix', 'STAGE')
    const { order, deliveryId } = await queueOne()
    const result = await send()
    assert.equal(result.sent, 1)
    const [sent] = google.sent
    assert.equal(sent!.authorization, 'Bearer access-token')
    assert.equal(sent!.message.fid, FID)
    assert.equal('token' in sent!.message, false)
    assert.equal(sent!.message.notification, undefined)
    assert.equal(sent!.message.android.priority, 'HIGH')
    const ttl = Number(sent!.message.android.ttl.replace('s', ''))
    assert.ok(ttl > 6 * 3600 - 120 && ttl <= 6 * 3600, sent!.message.android.ttl)
    assert.deepEqual(Object.keys(sent!.message.data).sort(), ['at', 'body', 'device', 'event', 'path', 'title', 'type', 'typeName'])
    assert.ok(Object.values(sent!.message.data).every((v) => typeof v === 'string'))
    assert.equal(sent!.message.data.title, `STAGE New order ${order.orderNumber}`)
    assert.equal(sent!.message.data.device, scanner.deviceId)
    assert.ok(!JSON.stringify(sent!.message).includes(CUSTOMER) && !JSON.stringify(sent!.message).includes('example.test'))
    const { payload } = await jwtVerify(google.assertions[0]!, await (await import('jose')).importSPKI(keys.publicKey, 'RS256'), { audience: 'https://oauth2.googleapis.com/token' })
    assert.equal(payload.iss, 'push@throwaway-project.example.test')
    assert.equal(payload.scope, 'https://www.googleapis.com/auth/firebase.messaging')
    assert.equal((await delivery(deliveryId)).status, 'SENT')
    await db.setting.deleteMany({ where: { key: 'mobile_push_title_prefix' } })
    assert.equal((await send()).sent, 0)
  })

  await t.test('503 with Retry-After is retried later, not before', async () => {
    const { deliveryId } = await queueOne()
    google.replies.push(fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE', { 'retry-after': '600' }))
    const first = await send()
    assert.equal(first.retried, 1)
    const row = await delivery(deliveryId)
    assert.equal(row.status, 'PENDING')
    assert.equal(row.claimToken, null)
    assert.ok(row.availableAt.getTime() > Date.now() + 590_000)
    assert.equal((await send()).sent, 0)
    assert.equal((await runPushSender({ now: new Date(Date.now() + 700_000) })).sent, 1)
  })

  await t.test('older than 6 hours expires unsent; a claim left by a dead pass is sent again', async () => {
    const { deliveryId } = await queueOne()
    const { eventId } = await delivery(deliveryId)
    await db.pushEvent.update({ where: { id: eventId }, data: { occurredAt: new Date(Date.now() - 6 * HOUR - 1000) } })
    assert.equal((await send()).expired, 1)
    assert.equal(google.sent.length, 0)
    assert.equal((await delivery(deliveryId)).status, 'EXPIRED')

    const dead = await queueOne()
    await db.pushDelivery.update({ where: { id: dead.deliveryId }, data: { claimToken: 'dead', claimedAt: new Date() } })
    assert.equal((await send()).sent, 0, 'a fresh claim is left alone')
    await db.pushDelivery.update({ where: { id: dead.deliveryId }, data: { claimedAt: new Date(Date.now() - 5 * 60_000) } })
    assert.equal((await send()).sent, 1)
  })

  await t.test('UNREGISTERED clears the FID and ends the queue, unless it was replaced meanwhile', async () => {
    const replaced = await queueOne()
    const next = `fcm-next-${randomUUID()}`
    google.replies.push(async () => {
      await db.mobileDevice.update({ where: { id: scanner.deviceId }, data: { pushFid: next } })
      return fcmError(404, 'NOT_FOUND', 'UNREGISTERED')()
    })
    await send()
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: scanner.deviceId } })).pushFid, next)
    assert.equal((await delivery(replaced.deliveryId)).status, 'PENDING')
    await send()
    assert.equal(google.sent.at(-1)!.message.fid, next)

    const gone = await queueOne()
    google.replies.push(fcmError(404, 'NOT_FOUND', 'UNREGISTERED'))
    const result = await send()
    assert.equal(result.unregistered, 1)
    assert.equal((await db.mobileDevice.findUniqueOrThrow({ where: { id: scanner.deviceId } })).pushFid, null)
    assert.equal((await delivery(gone.deliveryId)).status, 'FAILED')
    await put(scanner.token, { fid: FID })
  })

  await t.test('another 4xx fails for good; 401 keeps the queue and warns once', async () => {
    const bad = await queueOne()
    google.replies.push(fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT'))
    assert.equal((await send()).failed, 1)
    assert.equal((await delivery(bad.deliveryId)).status, 'FAILED')
    assert.equal((await delivery(bad.deliveryId)).lastError, '400 INVALID_ARGUMENT')

    const warnings = () => db.activityLog.count({ where: { action: 'mobile_push_configuration_refused' } })
    const before = await warnings()
    const kept = await queueOne()
    google.replies.push(fcmError(401, 'UNAUTHENTICATED'), fcmError(401, 'UNAUTHENTICATED'))
    const first = await send()
    assert.match(first.configProblem!, /401/)
    assert.ok(!first.configProblem!.includes('secret-detail'))
    await runPushSender({ now: new Date(Date.now() + 10 * 60_000) })
    assert.equal((await delivery(kept.deliveryId)).status, 'PENDING')
    assert.equal(await warnings(), before + 1)
    assert.equal((await runPushSender({ now: new Date(Date.now() + 20 * 60_000) })).sent, 1)
  })

  await t.test('revoked, type switched off or user changed between queue and send: not sent', async () => {
    const revoked = await queueOne()
    await db.mobileDevice.update({ where: { id: scanner.deviceId }, data: { revokedAt: new Date() } })
    assert.equal((await send()).cancelled, 1)
    assert.equal((await delivery(revoked.deliveryId)).status, 'CANCELLED')
    await db.mobileDevice.update({ where: { id: scanner.deviceId }, data: { revokedAt: null } })

    const off = await queueOne()
    await put(scanner.token, { on: { NEW_ORDER: false } })
    assert.equal((await delivery(off.deliveryId)).status, 'CANCELLED')
    await put(scanner.token, { on: { NEW_ORDER: true } })

    const changed = await queueOne()
    await db.user.update({ where: { id: scanner.user.id }, data: { sessionVersion: { increment: 1 } } })
    assert.equal((await send()).cancelled, 1)
    assert.equal((await delivery(changed.deliveryId)).status, 'CANCELLED')
    await db.user.update({ where: { id: scanner.user.id }, data: { sessionVersion: { decrement: 1 } } })
    assert.equal(google.sent.length, 0)
  })

  await t.test('switching off cancels the queue and forgets the baseline; switching on again sends nothing old', async () => {
    const queued = await queueOne()
    await pushOn(false)
    assert.deepEqual(await runMobilePushPass(), { skipped: true, reason: 'scanner notifications are switched off' })
    assert.equal((await delivery(queued.deliveryId)).status, 'CANCELLED')
    const whileOff = await mkOrder()
    await pushOn(true)
    const first = await runMobilePushPass()
    assert.ok(!('skipped' in first) && first.baseline && first.sent === 0)
    assert.equal((await events('NEW_ORDER', whileOff.id))[0]!.suppressed, true)
    assert.equal(google.sent.length, 0)
  })

  await t.test('test message, its refusal in plain words, and the rate limit', async () => {
    await clearRateLimit(pushTestRateLimitKey(scanner.deviceId))
    google.sent.length = 0
    const ok = await call(pushTest.POST, scanner.token, { method: 'POST', body: {} })
    assert.deepEqual([ok.status, ok.body], [200, { sent: true }])
    assert.equal(google.sent[0]!.message.data.type, 'TEST')
    google.replies.push(fcmError(400, 'INVALID_ARGUMENT'))
    const refused = await call(pushTest.POST, scanner.token, { method: 'POST', body: {} })
    assert.equal(refused.status, 422)
    assert.ok(!JSON.stringify(refused.body).includes(FID) && !JSON.stringify(refused.body).includes('secret-detail'))
    for (let i = 0; i < 3; i++) await call(pushTest.POST, scanner.token, { method: 'POST', body: {} })
    assert.equal((await call(pushTest.POST, scanner.token, { method: 'POST', body: {} })).status, 429)
  })

  await t.test('an expired pairing gets nothing: what was queued is cancelled and nothing new is queued', async () => {
    const DAY = 24 * HOUR
    const before = await db.mobileDevice.findUniqueOrThrow({ where: { id: scanner.deviceId }, select: { createdAt: true, lastSeenAt: true } })
    try {
      for (const data of [
        { lastSeenAt: new Date(Date.now() - 31 * DAY), createdAt: new Date(Date.now() - 100 * DAY) },
        { lastSeenAt: new Date(), createdAt: new Date(Date.now() - 366 * DAY) },
      ]) {
        await db.mobileDevice.update({ where: { id: scanner.deviceId }, data: before })
        const queued = await queueOne()
        await db.mobileDevice.update({ where: { id: scanner.deviceId }, data })
        google.sent.length = 0
        const result = await send()
        assert.deepEqual([result.sent, result.cancelled], [0, 1])
        assert.equal(google.sent.length, 0)
        assert.equal((await delivery(queued.deliveryId)).status, 'CANCELLED')

        const order = await mkOrder()
        await runPushProducer()
        assert.equal((await events('NEW_ORDER', order.id)).length, 1)
        assert.equal((await deliveriesFor(order.id, scanner.deviceId)).length, 0)
      }
    } finally {
      await db.mobileDevice.update({ where: { id: scanner.deviceId }, data: before })
    }
  })

  await t.test('revoking a scanner deletes its FID, switches and queue', async () => {
    const queued = await queueOne()
    web.session = {
      user: { id: other.user.id, email: other.user.email, name: other.user.name, role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true, sessionVersion: 1, sessionAuthTime: Math.floor(Date.now() / 1000) },
    }
    assert.deepEqual(await actions.revokeMobileDevice(scanner.deviceId), { ok: true })
    web.session = null
    const device = await db.mobileDevice.findUniqueOrThrow({ where: { id: scanner.deviceId }, include: { pushTypes: true } })
    assert.equal(device.pushFid, null)
    assert.equal(device.pushTypes.length, 0)
    assert.equal(await db.pushDelivery.count({ where: { id: queued.deliveryId } }), 0)
  })

  await t.test('retention empties old events but keeps their keys, so nothing is announced twice', async () => {
    const { purgeExpiredData } = await import('../../lib/data-retention.ts')
    const order = await mkOrder()
    await runPushProducer()
    await db.pushEvent.updateMany({ where: { sourceKey: order.id }, data: { createdAt: new Date(Date.now() - 31 * 24 * HOUR) } })
    await purgeExpiredData()
    const [event] = await events('NEW_ORDER', order.id)
    assert.deepEqual([event!.title, event!.body, event!.path], ['', '', null])
    assert.equal((await runPushProducer() as any).events, 0)
  })

  await t.test('a scanner about to expire from disuse is warned once per idle period, and only it', async (t) => {
    const DAY = 24 * HOUR
    const ago = (days: number) => new Date(Date.now() - days * DAY)
    const londonDay = (date: Date) => date.toLocaleDateString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric' })
    const made: string[] = []
    /** A phone with an address and one type on, last used `unused` days ago and paired `age` days ago. */
    const phone = async (unused: number, age = 100) => {
      const device = await mkDevice({ role: 'WAREHOUSE' })
      made.push(device.deviceId)
      await db.mobileDevice.update({ where: { id: device.deviceId }, data: { pushFid: `fid-${randomUUID()}`, createdAt: ago(age), lastSeenAt: ago(unused) } })
      await db.mobileDevicePushType.create({ data: { deviceId: device.deviceId, type: 'NEW_ORDER', enabledAt: ago(age) } })
      return device
    }
    const row = (id: string) => db.mobileDevice.findUniqueOrThrow({ where: { id } })
    const set = (id: string, data: Record<string, unknown>) => db.mobileDevice.update({ where: { id }, data })
    const warnings = (deviceId: string) => db.pushDelivery.findMany({ where: { deviceId, event: { type: 'PAIRING_EXPIRY' } }, include: { event: true }, orderBy: { createdAt: 'asc' } })
    const fresh = async () => {
      await db.pushDelivery.deleteMany({})
      await db.pushEvent.deleteMany({ where: { type: 'PAIRING_EXPIRY' } })
      await db.mobileDevice.updateMany({ where: { id: { in: made } }, data: { revokedAt: new Date() } })
      google.sent.length = 0
      google.replies.length = 0
    }
    await pushOn(true)
    await runPushProducer()
    await fresh()

    await t.test('the message, to that scanner only; sending it is not use of the pairing', async () => {
      await fresh()
      await setting('mobile_push_title_prefix', 'STAGE')
      const idle = await phone(26)
      const busy = await phone(24)
      const today = await phone(0, 0)
      const before = (await row(idle.deviceId)).lastSeenAt!
      await runPushProducer()
      assert.equal((await warnings(idle.deviceId)).length, 1)
      assert.equal((await warnings(busy.deviceId)).length + (await warnings(today.deviceId)).length, 0)
      assert.equal(await db.pushDelivery.count({ where: { event: { type: 'PAIRING_EXPIRY' } } }), 1)
      assert.equal((await send()).sent, 1)
      const { data, android } = google.sent[0]!.message
      assert.deepEqual(Object.keys(data).sort(), ['at', 'body', 'device', 'event', 'title', 'type', 'typeName'])
      assert.equal(data.type, 'PAIRING_EXPIRY')
      assert.equal(data.typeName, 'Scanner pairing')
      assert.equal(data.device, idle.deviceId)
      assert.equal(data.title, 'STAGE Scanner pairing expires soon')
      assert.equal(data.body, `Open the IMS Scanner app before ${londonDay(new Date(before.getTime() + 30 * DAY))} to stay paired.`)
      // Kept for the phone until the pairing ends (4 days here), not the 6 hours of a work notification.
      const ttl = Number(android.ttl.replace('s', ''))
      assert.ok(ttl > 4 * 86400 - 120 && ttl <= 4 * 86400, android.ttl)
      assert.equal((await row(idle.deviceId)).lastSeenAt!.getTime(), before.getTime())
      await db.setting.deleteMany({ where: { key: 'mobile_push_title_prefix' } })
    })

    await t.test('repeated passes, overlapping passes and a retry give no second warning', async () => {
      await fresh()
      const idle = await phone(26)
      await Promise.all([runPushProducer(), runPushProducer(), runPushProducer()])
      assert.equal((await warnings(idle.deviceId)).length, 1)
      google.replies.push(fcmError(503, 'UNAVAILABLE'))
      assert.equal((await send()).retried, 1)
      await runPushProducer()
      // Seven hours on: a work notification would have expired.
      await db.pushEvent.updateMany({ where: { type: 'PAIRING_EXPIRY' }, data: { occurredAt: new Date(Date.now() - 7 * HOUR) } })
      assert.equal((await runPushSender({ now: new Date(Date.now() + HOUR) })).sent, 1)
      await Promise.all([runMobilePushPass(), runMobilePushPass()])
      await runMobilePushPass()
      assert.equal(google.sent.length, 2, 'the refused attempt and the one that arrived')
      assert.equal(new Set(google.sent.map((s) => s.message.data.event)).size, 1)
      assert.equal((await warnings(idle.deviceId)).length, 1)
    })

    await t.test('opening the app cancels a queued warning, and going idle again gives a new one', async () => {
      await fresh()
      const idle = await phone(26)
      await runPushProducer()
      assert.equal((await call(meta.GET, idle.token)).status, 200)
      assert.ok((await row(idle.deviceId)).lastSeenAt!.getTime() > Date.now() - 60_000)
      assert.deepEqual([(await send()).cancelled, google.sent.length], [1, 0])
      await runPushProducer()
      assert.equal((await warnings(idle.deviceId)).length, 1)
      await set(idle.deviceId, { lastSeenAt: ago(27) })
      await runPushProducer()
      assert.equal((await warnings(idle.deviceId)).length, 2)
      assert.equal((await send()).sent, 1)
    })

    await t.test('revoked, expired, without an address or without a type: no warning, also between queue and send', async () => {
      await fresh()
      const revoked = await phone(26)
      await set(revoked.deviceId, { revokedAt: new Date() })
      const expired = await phone(31)
      const unaddressed = await phone(26)
      await set(unaddressed.deviceId, { pushFid: null })
      const silent = await phone(26)
      await db.mobileDevicePushType.deleteMany({ where: { deviceId: silent.deviceId } })
      await runPushProducer()
      for (const device of [revoked, expired, unaddressed, silent]) assert.equal((await warnings(device.deviceId)).length, 0)

      for (const lose of [
        (id: string) => set(id, { revokedAt: new Date() }),
        (id: string) => set(id, { pushFid: null }),
        (id: string) => db.mobileDevicePushType.deleteMany({ where: { deviceId: id } }),
      ]) {
        const device = await phone(26)
        await runPushProducer()
        await lose(device.deviceId)
        assert.equal((await send()).cancelled, 1)
        assert.equal((await warnings(device.deviceId))[0]!.status, 'CANCELLED')
      }
      const late = await phone(29.5)
      await runPushProducer()
      assert.equal((await runPushSender({ now: new Date(Date.now() + DAY) })).cancelled, 1)
      assert.equal((await warnings(late.deviceId))[0]!.status, 'CANCELLED')
      assert.equal(google.sent.length, 0)
    })

    await t.test('push off sends nothing; a scanner already in the window when it is switched on is warned', async () => {
      await fresh()
      const idle = await phone(28)
      await pushOn(false)
      await runMobilePushPass()
      assert.equal((await warnings(idle.deviceId)).length, 0)
      await pushOn(true)
      const first = await runMobilePushPass()
      assert.ok(!('skipped' in first) && first.baseline)
      assert.equal(google.sent.filter((s) => s.message.data.device === idle.deviceId).length, 1)
      assert.equal((await warnings(idle.deviceId))[0]!.event.suppressed, false)
    })

    await t.test('the 365-day limit is warned about once, with its own text, however often the app is used', async () => {
      await fresh()
      const oldPhone = await phone(0, 361)
      await runPushProducer()
      await set(oldPhone.deviceId, { lastSeenAt: new Date(Date.now() - 1000) })
      await runPushProducer()
      const all = await warnings(oldPhone.deviceId)
      assert.equal(all.length, 1)
      assert.equal(all[0]!.event.title, 'Scanner pairing ends soon')
      const createdAt = (await row(oldPhone.deviceId)).createdAt
      assert.equal(all[0]!.event.body, `This pairing ends on ${londonDay(new Date(createdAt.getTime() + 365 * DAY))}. Before then, pair the IMS Scanner app again with a new code.`)
      assert.equal((await send()).sent, 1)
    })

    await t.test('it is not a type that can be switched on or off', async () => {
      await fresh()
      const idle = await phone(0)
      const state = await call(push.GET, idle.token)
      assert.ok(!state.body.types.some((x: any) => x.id === 'PAIRING_EXPIRY'))
      assert.equal((await put(idle.token, { on: { PAIRING_EXPIRY: false } })).status, 422)
    })
  })
})
