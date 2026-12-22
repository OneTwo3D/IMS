/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCAN LOOKUP AND BARCODE ATTACH against a real database (lib/products/scan-code.ts, app/actions/product-barcode.ts).
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'barcode-op', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'barcode-op', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

test('scan lookup and barcode attach', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const { db, run, mkProduct, restore } = await mobileFixtures()
  const { findProductsByScan } = await import('@/lib/products/scan-code')
  const { setProductBarcode } = await import('@/app/actions/product-barcode')
  t.after(restore)

  const barcodeOf = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id } })).barcode
  const digits = (n: number) => Array.from({ length: n }, () => randomInt(10)).join('')
  const ean = () => {
    const body = `9${digits(11)}`
    const sum = [...body].reverse().reduce((total, d, i) => total + Number(d) * (i % 2 === 0 ? 3 : 1), 0)
    return `${body}${(10 - (sum % 10)) % 10}`
  }

  await t.test('finds by barcode, then SKU, then MPN, and stops at the first kind that matches', async () => {
    const code = `${run}-CODE`
    const byBarcode = await mkProduct('by-barcode', undefined, { barcode: code })
    const bySku = await mkProduct('CODE', undefined)
    const byMpn = await mkProduct('by-mpn', undefined, { mpn: code })
    assert.deepEqual(await findProductsByScan(` ${code}\r\n`), { matchedBy: 'barcode', productIds: [byBarcode.id] })
    await db.product.update({ where: { id: byBarcode.id }, data: { barcode: null } })
    assert.deepEqual(await findProductsByScan(code.toLowerCase()), { matchedBy: 'sku', productIds: [bySku.id] })
    await db.product.update({ where: { id: bySku.id }, data: { sku: `${run}-renamed` } })
    assert.deepEqual(await findProductsByScan(code.toLowerCase()), { matchedBy: 'mpn', productIds: [byMpn.id] })
    assert.deepEqual(await findProductsByScan(`${run}-%`), { matchedBy: null, productIds: [] }, '% is literal')
  })

  await t.test('finds a UPC-A scan stored as EAN-13, and the reverse', async () => {
    const upc = digits(12)
    const a = await mkProduct('upc-a', undefined, { barcode: `0${upc}` })
    assert.deepEqual((await findProductsByScan(upc)).productIds, [a.id])
    const upc2 = digits(12)
    const b = await mkProduct('upc-b', undefined, { barcode: upc2 })
    assert.deepEqual((await findProductsByScan(`0${upc2}`)).productIds, [b.id])
  })

  await t.test('returns every product sharing an MPN, and no archived ones', async () => {
    const mpn = `${run}-MPN`
    const x = await mkProduct('mpn-x', undefined, { mpn })
    const y = await mkProduct('mpn-y', undefined, { mpn })
    await mkProduct('mpn-z', undefined, { mpn, lifecycleStatus: 'ARCHIVED' })
    assert.deepEqual((await findProductsByScan(mpn)).productIds, [x.id, y.id])
  })

  await t.test('attaches a barcode and logs the old and new value', async () => {
    const p = await mkProduct('attach')
    const code = ean()
    assert.deepEqual(await setProductBarcode({ productId: p.id, barcode: ` ${code}\n` }), { ok: true, barcode: code })
    assert.equal(await barcodeOf(p.id), code)
    const next = ean()
    await setProductBarcode({ productId: p.id, barcode: next })
    const logs = await db.activityLog.findMany({ where: { entityId: p.id, action: 'barcode_changed' }, orderBy: { createdAt: 'asc' } })
    assert.equal(logs.length, 2)
    assert.deepEqual([(logs[1].metadata as any).from, (logs[1].metadata as any).to], [code, next])
    // Setting what is already there changes nothing.
    assert.deepEqual(await setProductBarcode({ productId: p.id, barcode: next }), { ok: true, barcode: next })
    assert.equal(await db.activityLog.count({ where: { entityId: p.id, action: 'barcode_changed' } }), 2)
  })

  await t.test('reports the owner on conflict, also for the UPC-A/EAN-13 twin, and changes nothing', async () => {
    const upc = digits(12)
    const owner = await mkProduct('owner', undefined, { barcode: upc })
    const other = await mkProduct('other')
    for (const barcode of [upc, `0${upc}`]) {
      const result = await setProductBarcode({ productId: other.id, barcode })
      assert.ok(!result.ok && result.code === 'conflict')
      assert.deepEqual(result.owner, { productId: owner.id, sku: owner.sku, name: owner.name })
    }
    const wrong = await setProductBarcode({ productId: other.id, barcode: upc, moveFromProductId: other.id })
    assert.ok(!wrong.ok && wrong.code === 'conflict')
    assert.equal(await barcodeOf(other.id), null)
    assert.equal(await barcodeOf(owner.id), upc)

    // Named as the current owner: moved.
    const moved = await setProductBarcode({ productId: other.id, barcode: upc, moveFromProductId: owner.id })
    assert.equal(moved.ok, true)
    assert.equal(await barcodeOf(owner.id), null)
    assert.equal(await barcodeOf(other.id), upc)
    // The same move again is already done.
    assert.equal((await setProductBarcode({ productId: other.id, barcode: upc, moveFromProductId: owner.id })).ok, true)
  })

  await t.test('two claims at once of a UPC-A and its EAN-13 twin: one product gets it, the other a conflict', async () => {
    for (let round = 0; round < 15; round += 1) {
      const [x, y] = await Promise.all([mkProduct(`race-x${round}`), mkProduct(`race-y${round}`)])
      const upc = digits(12)
      const results = await Promise.all([
        setProductBarcode({ productId: x.id, barcode: upc }),
        setProductBarcode({ productId: y.id, barcode: `0${upc}` }),
      ])
      assert.deepEqual(results.map((r) => (r.ok ? 'ok' : r.code)).sort(), ['conflict', 'ok'], `round ${round}`)
      assert.equal(await db.product.count({ where: { barcode: { in: [upc, `0${upc}`] } } }), 1, `round ${round}`)
    }
  })

  await t.test('a wrong check digit saves with a warning; an empty barcode is refused', async () => {
    const p = await mkProduct('warn')
    const good = ean()
    const bad = good.slice(0, 12) + ((Number(good[12]) + 1) % 10)
    const result = await setProductBarcode({ productId: p.id, barcode: bad })
    assert.ok(result.ok && /check digit/.test(result.warning ?? ''))
    const empty = await setProductBarcode({ productId: p.id, barcode: ' \r\n' })
    assert.ok(!empty.ok && empty.code === 'refused')
    assert.equal(await barcodeOf(p.id), bad)
  })
})
