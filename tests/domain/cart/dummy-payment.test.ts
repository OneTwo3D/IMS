import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/** THE DUMMY PAYMENT PROVIDER (lib/domain/cart/providers/dummy-payment): it takes no money, so it must never run where goods would be given away. */

const settings = new Map<string, string>()
mock.module('@/lib/settings-store', { namedExports: { getSettingValue: async (key: string) => settings.get(key) ?? null } })

const load = () => import('@/lib/domain/cart/providers/dummy-payment')

const SECRET = 'dummy-secret-Value-That-Must-Not-Show-123'
const DEV = { IMS_INSTANCE_ROLE: 'development' }
const request = (checkoutId: string = randomUUID(), hint?: string) => ({ checkoutId, amount: '37.69', currency: 'GBP', returnUrl: null, hint })

type Provider = Awaited<ReturnType<typeof load>>['dummyPaymentProvider'] extends (...args: never[]) => infer P ? P : never
const METHODS: [string, (provider: Provider) => Promise<unknown>][] = [
  ['start', (p) => p.start(request('refused'))],
  ['status', (p) => p.status('dummy_refused')],
  ['capture', (p) => p.capture('dummy_refused', '1.00')],
  ['refund', (p) => p.refund('dummy_refused', '1.00', 'key-1')],
  ['verifyNotification', (p) => p.verifyNotification({ headers: new Headers(), rawBody: Buffer.from('{}') })],
]

const REFUSED: [string, Record<string, string | undefined>][] = [
  ['production', { IMS_INSTANCE_ROLE: 'production' }],
  ['production, spelled with capitals and spaces', { IMS_INSTANCE_ROLE: ' Production ' }],
  ['a mistyped role', { IMS_INSTANCE_ROLE: 'prod' }],
  ['production with the e2e flag', { IMS_INSTANCE_ROLE: 'production', E2E_TEST_MODE: '1' }],
  ['undeclared', {}],
  ['undeclared, NODE_ENV production', { NODE_ENV: 'production' }],
  ['undeclared, NODE_ENV development', { NODE_ENV: 'development' }],
  ['undeclared with the e2e flag', { E2E_TEST_MODE: '1' }],
]

test('it refuses on production, on a mistyped role and on an undeclared instance: every method throws', async () => {
  const { dummyPaymentAllowed, dummyPaymentProvider, DummyPaymentRefusedError } = await load()
  settings.set('cart_dummy_payment_secret', SECRET)
  for (const [name, env] of REFUSED) {
    assert.equal(dummyPaymentAllowed(env), false, name)
    for (const [method, call] of METHODS) {
      await assert.rejects(call(dummyPaymentProvider(env)), (error: Error) => error instanceof DummyPaymentRefusedError && !error.message.includes(SECRET), `${name}: ${method}`)
    }
  }
})

test('it runs on stage, development and e2e', async () => {
  const { dummyPaymentAllowed, dummyPaymentProvider } = await load()
  for (const role of ['stage', 'development', 'e2e', ' Stage ']) {
    assert.equal(dummyPaymentAllowed({ IMS_INSTANCE_ROLE: role }), true, role)
    assert.equal((await dummyPaymentProvider({ IMS_INSTANCE_ROLE: role }).start(request())).state, 'authorised', role)
  }
})

test('the instance is asked on every call, not once when the provider is made', async () => {
  const { dummyPaymentProvider, DummyPaymentRefusedError } = await load()
  const env: Record<string, string> = { IMS_INSTANCE_ROLE: 'development' }
  const provider = dummyPaymentProvider(env)
  const { reference } = await provider.start(request())
  env.IMS_INSTANCE_ROLE = 'production'
  await assert.rejects(provider.status(reference), DummyPaymentRefusedError)
})

test('the hint decides the outcome', async () => {
  const { dummyPaymentProvider } = await load()
  const provider = dummyPaymentProvider(DEV)
  for (const [hint, state] of [[undefined, 'authorised'], ['fail', 'failed'], ['pending', 'pending']] as const) {
    const started = await provider.start(request(randomUUID(), hint))
    assert.deepEqual([started.state, started.redirectUrl], [state, null], String(hint))
    assert.deepEqual(await provider.status(started.reference), { state, amount: '37.69', currency: 'GBP', redirectUrl: null }, String(hint))
    assert.deepEqual([started.amount, started.currency], ['37.69', 'GBP'], String(hint))
  }
})

test('start is idempotent per checkout, whichever instance is asked, and the reference follows from the checkout', async () => {
  const { dummyPaymentProvider, dummyReference } = await load()
  const checkoutId = randomUUID()
  const first = await dummyPaymentProvider(DEV).start(request(checkoutId, 'pending'))
  const second = await dummyPaymentProvider(DEV).start(request(checkoutId, 'fail'))
  assert.deepEqual(second, first)
  assert.equal(first.reference, dummyReference(checkoutId))
  assert.equal((await dummyPaymentProvider(DEV).status(first.reference)).state, 'pending')
  await assert.rejects(dummyPaymentProvider(DEV).status('dummy_never-started'))
})

test('capture and refund stay within what was authorised, and a repeated capture takes nothing more', async () => {
  const { dummyPaymentProvider } = await load()
  const provider = dummyPaymentProvider(DEV)
  const { reference } = await provider.start(request())
  assert.deepEqual(await provider.refund(reference, '1.00', 'early'), { ok: false, code: 'not_captured' })
  assert.deepEqual(await provider.capture(reference, '37.70'), { ok: false, code: 'amount_too_high' })
  // A capture answers what it took, as `start` answers what was authorised.
  assert.deepEqual(await provider.capture(reference, '37.69'), { ok: true, amount: '37.69', currency: 'GBP' })
  assert.deepEqual(await provider.capture(reference, '37.690'), { ok: true, amount: '37.69', currency: 'GBP' })
  assert.deepEqual(await provider.capture(reference, '10.00'), { ok: false, code: 'already_captured' })
  assert.deepEqual(await provider.refund(reference, '30.00', 'first'), { ok: true })
  assert.deepEqual(await provider.refund(reference, '7.70', 'more'), { ok: false, code: 'amount_too_high' })
  assert.deepEqual(await provider.refund(reference, '7.69', 'rest'), { ok: true })
  assert.deepEqual(await provider.capture('dummy_never-started', '1.00'), { ok: false, code: 'unknown_reference' })
  const failed = await provider.start(request(randomUUID(), 'fail'))
  assert.deepEqual(await provider.capture(failed.reference, '37.69'), { ok: false, code: 'not_authorised' })
})

test('a refund key is one refund: repeated it gives the first answer, and it stands for one amount only', async () => {
  const { dummyPaymentProvider } = await load()
  const provider = dummyPaymentProvider(DEV)
  const { reference } = await provider.start(request())
  // A refusal is an answer too: the key keeps it, and a new attempt needs a new key.
  assert.deepEqual(await provider.refund(reference, '10.00', 'a'), { ok: false, code: 'not_captured' })
  await provider.capture(reference, '37.69')
  assert.deepEqual(await provider.refund(reference, '10.00', 'a'), { ok: false, code: 'not_captured' })
  // Twice, also through another instance and with the amount written otherwise, is one refund.
  assert.deepEqual(await provider.refund(reference, '20.00', 'b'), { ok: true })
  assert.deepEqual(await dummyPaymentProvider(DEV).refund(reference, '20.0', 'b'), { ok: true })
  assert.deepEqual(await provider.refund(reference, '5.00', 'b'), { ok: false, code: 'key_reused' })
  assert.deepEqual(await provider.refund(reference, '20.00', 'b'), { ok: true })
  assert.deepEqual(await provider.refund(reference, '17.69', 'c'), { ok: true })
  assert.deepEqual(await provider.refund(reference, '0.01', 'd'), { ok: false, code: 'amount_too_high' })
  // A key counts for one payment.
  const other = await provider.start(request())
  await provider.capture(other.reference, '37.69')
  assert.deepEqual(await provider.refund(other.reference, '5.00', 'b'), { ok: true })
})

test('a notification is accepted only with the HMAC-SHA256 of the raw body under the secret', async () => {
  const { dummyPaymentProvider, DUMMY_SIGNATURE_HEADER } = await load()
  const provider = dummyPaymentProvider(DEV)
  const body = JSON.stringify({ reference: 'dummy_abc', state: 'authorised', amount: '37.69', currency: 'GBP' })
  const sign = (raw: string, secret = SECRET) => createHmac('sha256', secret).update(raw).digest('hex')
  const verify = (rawBody: string, signature: string | null) =>
    provider.verifyNotification({ headers: new Headers(signature === null ? {} : { [DUMMY_SIGNATURE_HEADER]: signature }), rawBody: Buffer.from(rawBody) })

  settings.set('cart_dummy_payment_secret', SECRET)
  assert.deepEqual(await verify(body, sign(body)), { ok: true, reference: 'dummy_abc', state: 'authorised', amount: '37.69', currency: 'GBP' })
  for (const [name, raw, signature] of [
    ['no signature', body, null], ['an empty one', body, ''], ['another secret', body, sign(body, 'other')], ['a shorter one', body, sign(body).slice(0, 63)],
    ['a longer one', body, `${sign(body)}0`], ['not hex', body, 'z'.repeat(64)], ['another body', `${body} `, sign(body)],
  ] as const) {
    assert.deepEqual(await verify(raw, signature), { ok: false }, name)
  }
  // Signed, and still not a notification.
  for (const raw of [
    'not json', '[]', 'null', JSON.stringify({ reference: '', state: 'authorised', amount: '1.00', currency: 'GBP' }),
    JSON.stringify({ reference: 'r', state: 'captured', amount: '1.00', currency: 'GBP' }), JSON.stringify({ reference: 'r', state: 'failed', amount: 1, currency: 'GBP' }),
    JSON.stringify({ reference: 'r', state: 'failed', amount: '-1.00', currency: 'GBP' }), JSON.stringify({ reference: 'r', state: 'failed', amount: '1.00' }),
  ]) {
    assert.deepEqual(await verify(raw, sign(raw)), { ok: false }, raw)
  }
  // The signature is over the bytes as received: a byte order mark is part of them, and bytes that are no UTF-8 are no notification.
  const bytes = (raw: Uint8Array) => provider.verifyNotification({ headers: new Headers({ [DUMMY_SIGNATURE_HEADER]: createHmac('sha256', SECRET).update(raw).digest('hex') }), rawBody: raw })
  assert.equal((await bytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)]))).ok, true, 'byte order mark')
  assert.deepEqual(await bytes(Buffer.from(body.replace('dummy_abc', 'dummy_\u00ff'), 'latin1')), { ok: false }, 'not UTF-8')
  for (const stored of [undefined, '']) {
    settings.delete('cart_dummy_payment_secret')
    if (stored !== undefined) settings.set('cart_dummy_payment_secret', stored)
    assert.deepEqual(await verify(body, sign(body)), { ok: false }, `no secret: ${JSON.stringify(stored)}`)
    assert.deepEqual(await verify(body, createHmac('sha256', '').update(body).digest('hex')), { ok: false })
  }
})

test('the provider of the settings: none without the setting, the dummy by name where it may run, none for an unknown value', async () => {
  const { resolvePaymentProvider } = await import('@/lib/domain/cart/providers/payment')
  const before = process.env.IMS_INSTANCE_ROLE
  try {
    process.env.IMS_INSTANCE_ROLE = 'development'
    settings.delete('cart_payment_provider')
    assert.equal(await resolvePaymentProvider(), null)
    for (const value of ['', 'stripe', 'Dummy']) {
      settings.set('cart_payment_provider', value)
      assert.equal(await resolvePaymentProvider(), null, value)
    }
    settings.set('cart_payment_provider', 'dummy')
    assert.equal((await resolvePaymentProvider())?.id, 'dummy')
    process.env.IMS_INSTANCE_ROLE = 'production'
    assert.equal(await resolvePaymentProvider(), null)
  } finally {
    if (before === undefined) delete process.env.IMS_INSTANCE_ROLE
    else process.env.IMS_INSTANCE_ROLE = before
  }
})

test('the provider of an id is the dummy where it may run, and its title names a test', async () => {
  const { paymentProviderById } = await import('@/lib/domain/cart/providers/payment')
  const before = process.env.IMS_INSTANCE_ROLE
  try {
    process.env.IMS_INSTANCE_ROLE = 'stage'
    assert.deepEqual([paymentProviderById('dummy')?.id, paymentProviderById('dummy')?.title], ['dummy', 'Test payment'])
    assert.equal(paymentProviderById('stripe'), null)
    assert.equal(paymentProviderById(null), null)
    process.env.IMS_INSTANCE_ROLE = 'production'
    assert.equal(paymentProviderById('dummy'), null)
  } finally {
    if (before === undefined) delete process.env.IMS_INSTANCE_ROLE
    else process.env.IMS_INSTANCE_ROLE = before
  }
})
