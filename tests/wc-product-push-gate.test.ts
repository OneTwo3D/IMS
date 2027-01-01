import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * IMS -> WooCommerce product push is gated on `wc_sync_product_enabled` AND
 * `wc_sync_product_direction` (to_wc or both). The direction default is from_wc, which means
 * WooCommerce is the product master: IMS must not write names, prices or publish status to the
 * live store, whatever the caller did. An unreadable setting refuses the push.
 */

type Row = { key: string; value: string }

const state = {
  settings: [] as Row[],
  /** The credentials that actually went out on the wire, decoded from the Basic auth header. */
  wireCalls: [] as Array<{ url: string; method: string; body: string }>,
  settingsReadFails: false,
  /** Runs on every wire call, to change a setting while a push is in flight. */
  onWire: null as null | (() => void),
  /** The IMS name and the shop's name of the same product. */
  imsName: 'Widget',
  shopName: undefined as string | undefined,
}

function setSettings(rows: Row[]) {
  state.settings.splice(0, state.settings.length, ...rows)
}

function keysIn(where: unknown): string[] | null {
  const key = (where as { key?: { in?: unknown } } | undefined)?.key
  const list = (key as { in?: unknown } | undefined)?.in
  return Array.isArray(list) ? list.map(String) : null
}

const settingDelegate = {
  findMany: async ({ where }: { where?: unknown } = {}) => {
    if (state.settingsReadFails) throw new Error('settings unreadable')
    const wanted = keysIn(where)
    if (!wanted) return state.settings.map((row) => ({ ...row }))
    return state.settings.filter((row) => wanted.includes(row.key)).map((row) => ({ ...row }))
  },
  findUnique: async ({ where }: { where: { key: string } }) => {
    if (state.settingsReadFails) throw new Error('settings unreadable')
    return state.settings.find((row) => row.key === where.key) ?? null
  },
  // The settings store re-encrypts a plaintext sensitive value on read when an encryption
  // key is configured. Nothing here asserts on it; it must simply not explode.
  updateMany: async () => ({ count: 0 }),
}

const dbMock = {
  setting: settingDelegate,
  warehouse: { findMany: async () => [] },
  product: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      where.id === 'ims-1'
        ? {
            id: 'ims-1',
            sku: 'SKU-1',
            name: state.imsName,
            description: '',
            salesPriceBase: null,
            salePriceBase: null,
            barcode: null,
            type: 'SIMPLE',
            externalProductId: BigInt(4242),
            lifecycleStatus: 'ACTIVE',
            parent: null,
          }
        : null,
  },
  shoppingSyncLog: { create: async () => ({ id: 'log-1' }) },
  $executeRaw: async () => 1,
  $transaction: async (arg: unknown) => {
    if (typeof arg === 'function') return (arg as (tx: unknown) => Promise<unknown>)(dbMock)
    return Promise.all(arg as Promise<unknown>[])
  },
}

mock.module('@/lib/db', { namedExports: { db: dbMock } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })

/**
 * The HTTP boundary, not api.ts. Mocking `wcFetch`/`wcPut` would also replace the real
 * `getWcCredentials` (same module), which is half of what is under test. Recording the
 * Basic auth header instead asserts the credential that actually reached WooCommerce.
 */

mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async (url: URL | string, init?: { method?: string; body?: string }) => {
      state.wireCalls.push({ url: String(url), method: init?.method ?? 'GET', body: String(init?.body ?? '') })
      state.onWire?.()
      return new Response(JSON.stringify({ id: 4242, sku: 'SKU-1', name: state.shopName }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  },
})

const BASE: Row[] = [
  { key: 'wc_url', value: 'https://store.example.com' },
  { key: 'wc_consumer_key', value: 'ck' },
  { key: 'wc_consumer_secret', value: 'cs' },
  { key: 'wc_settings_version', value: '7' },
]

async function push(extra: Row[], opts: { unreadable?: boolean } = {}) {
  state.onWire = null
  setSettings([...BASE, ...extra])
  state.wireCalls.length = 0
  state.settingsReadFails = opts.unreadable === true
  const { pushImsProductToWc } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  try {
    return await pushImsProductToWc('ims-1')
  } finally {
    state.settingsReadFails = false
  }
}

const writes = () => state.wireCalls.filter((call) => call.method !== 'GET')

test('product sync disabled: nothing is read from or written to WooCommerce', async () => {
  const result = await push([{ key: 'wc_sync_product_enabled', value: 'false' }, { key: 'wc_sync_product_direction', value: 'to_wc' }])
  assert.equal(result.skipped, true)
  assert.deepEqual(state.wireCalls, [])
})

test('setting absent (fresh install): no push', async () => {
  const result = await push([])
  assert.equal(result.skipped, true)
  assert.deepEqual(state.wireCalls, [])
})

test('direction from_wc (the default): enabled sync still does not push', async () => {
  const result = await push([{ key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: 'from_wc' }])
  assert.equal(result.skipped, true)
  assert.deepEqual(state.wireCalls, [])
})

test('enabled with no direction row: from_wc is the default, no push', async () => {
  const result = await push([{ key: 'wc_sync_product_enabled', value: 'true' }])
  assert.equal(result.skipped, true)
  assert.deepEqual(state.wireCalls, [])
})

test('an unrecognised direction value does not push', async () => {
  const result = await push([{ key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: 'TO_WC ' }])
  assert.equal(result.skipped, true)
  assert.deepEqual(state.wireCalls, [])
})

test('settings unreadable: the push fails closed and writes nothing', async () => {
  const result = await push([{ key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: 'to_wc' }], { unreadable: true })
  assert.equal(result.success, false)
  assert.equal(result.skipped, undefined)
  assert.deepEqual(state.wireCalls, [])
})

for (const direction of ['to_wc', 'both']) {
  test(`enabled with direction ${direction}: the product is pushed`, async () => {
    const result = await push([{ key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: direction }])
    assert.equal(result.success, true, result.error)
    assert.equal(result.skipped, undefined)
    assert.equal(writes().length, 1)
    assert.equal(writes()[0].method, 'PUT')
  })
}

test('turned off (or switched to from_wc) while the push is in flight: the final write is not sent', async () => {
  for (const change of [
    { key: 'wc_sync_product_enabled', value: 'false' },
    { key: 'wc_sync_product_direction', value: 'from_wc' },
  ]) {
    const result = await push([{ key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: 'to_wc' }])
    assert.equal(result.success, true, 'CONTROL: the same push goes out when nothing changes')
    assert.equal(writes().length, 1)

    setSettings([...BASE, { key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: 'to_wc' }])
    state.wireCalls.length = 0
    // the operator saves the Sync page while the push is reading the WooCommerce product
    state.onWire = () => {
      state.onWire = null
      setSettings([...BASE, { key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: 'to_wc' }].map((row) => (row.key === change.key ? change : row)))
    }
    const { pushImsProductToWc } = await import('@/lib/connectors/woocommerce/sync/product-sync')
    const raced = await pushImsProductToWc('ims-1')
    state.onWire = null
    assert.equal(raced.skipped, true)
    assert.ok(state.wireCalls.length > 0, 'the push had started')
    assert.deepEqual(writes(), [], 'nothing may be written after the setting was turned off')
  }
})

test('decideWcProductPush names the reason: disabled, from_wc/unset/blank, or an unrecognised value', async () => {
  const { decideWcProductPush } = await import('@/lib/connectors/woocommerce/sync/product-push-gate')
  const reason = (enabled: string | null, direction: string | null) => {
    const d = decideWcProductPush(enabled, direction)
    return d.allowed ? 'allowed' : d.reason
  }
  assert.equal(reason('false', 'to_wc'), 'disabled')
  assert.equal(reason(null, 'to_wc'), 'disabled')
  for (const direction of ['from_wc', null, '']) assert.equal(reason('true', direction), 'direction_from_wc', String(direction))
  assert.equal(reason('true', 'sideways'), 'direction_unreadable')
  assert.equal(reason('true', 'to_wc'), 'allowed')
  assert.equal(reason('true', 'both'), 'allowed')
})

test('a name that differs from the shop only by the shop\'s encoding is not written back; a renamed one is', async () => {
  const on = [{ key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: 'to_wc' }]
  const sentName = async (imsName: string, shopName: string) => {
    state.imsName = imsName
    state.shopName = shopName
    try {
      const result = await push(on)
      assert.equal(result.success, true, result.error)
      return (JSON.parse(writes()[0].body) as { name?: string }).name
    } finally {
      state.imsName = 'Widget'
      state.shopName = undefined
    }
  }
  assert.equal(await sentName('Kit – A & B', 'Kit &#8211; A &amp; <em>B</em>'), undefined)
  assert.equal(await sentName('Kit – C', 'Kit &#8211; A'), 'Kit – C')
})

test('the name is sent HTML-encoded once, and is not written while the shop already reads as the IMS name', async () => {
  const on = [{ key: 'wc_sync_product_enabled', value: 'true' }, { key: 'wc_sync_product_direction', value: 'to_wc' }]
  const { cleanShopName } = await import('@/lib/products/shop-name')
  const sentName = async (imsName: string, shopName: string) => {
    state.imsName = imsName
    state.shopName = shopName
    try {
      const result = await push(on)
      assert.equal(result.success, true, result.error)
      return (JSON.parse(writes()[0].body) as { name?: string }).name
    } finally {
      state.imsName = 'Widget'
      state.shopName = undefined
    }
  }
  const cases: Array<[ims: string, encoded: string]> = [
    ['A & B', 'A &amp; B'],
    ['a < b', 'a &lt; b'],
    ['<b>x', '&lt;b&gt;x'],
    ['5 > 4', '5 &gt; 4'],
    // Plain text that looks like a code stays that text.
    ['A &amp; B', 'A &amp;amp; B'],
  ]
  for (const [ims, encoded] of cases) {
    assert.equal(await sentName(ims, 'Another name'), encoded, `renamed: ${ims}`)
    // What was sent reads back as the IMS name, so the next pull matches and the next push writes no name.
    assert.equal(cleanShopName(encoded), ims, `pull: ${ims}`)
    assert.equal(await sentName(ims, encoded), undefined, `second push: ${ims}`)
  }
  // An unchanged name is not written, however the shop stores it.
  assert.equal(await sentName('Widget', 'Widget'), undefined)
  assert.equal(await sentName('a < b', 'a < b'), undefined)
  assert.equal(await sentName('A & B', 'A & B'), undefined)
  // The shop's markup was removed once when the name came in: the IMS text is not cleaned a second time.
  assert.equal(await sentName('<b>x', '<b><b>x'), '&lt;b&gt;x', 'the shop reads as "x", not as the IMS text')
  assert.equal(await sentName('x', '<b>x'), undefined)
})
