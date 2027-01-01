import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { clampCouponDiscountAmount } from '@/lib/domain/accounting/coupon-discount-shape'
import { storeAndReadRefundCouponShares, type RefundCouponSharePlan } from '@/lib/domain/sales/refund-coupon-shares'
import { toDecimal } from '@/lib/domain/math/decimal'
import type { NewOrderWrite } from '@/lib/domain/sales/order-creation'

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// CENSUS of every writer of sales_order_lines: NULL in coupon_discount_amount means "the whole discount is the coupon's" and is for rows that existed before the column. Every writer other than the
// storefront import and the unpaid rewrite must store 0. A new writer fails this test until it is listed here and writes the column deliberately.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.tsx?$/.test(name)) out.push(path)
  }
  return out
}

const sources = ['app', 'lib'].flatMap((d) => walk(d)).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
const count = (text: string, re: RegExp): number => (text.match(re) ?? []).length

test('line creators: the set is pinned, and each non-import creator writes 0', () => {
  const salesOrderWrite = /\b(?:tx|db)\.salesOrder\.(?:create|update|upsert)\(/
  const creators = sources
    .filter(({ path }) => !path.includes('/generated/'))
    .map(({ path, text }) => ({
      path,
      n: count(text, /salesOrderLine\.(create|createMany|upsert)\(/g) + (salesOrderWrite.test(text) ? count(text, /\blines:\s*\{\s*create(Many)?:/g) : 0),
    }))
    .filter((c) => c.n > 0)
    .map((c) => `${c.path}:${c.n}`)
    .sort()
  assert.deepEqual(creators, [
    'app/actions/sales.ts:3', // edit-created lines, exchange replacement lines, clone: all write 0 (next test)
    'lib/connectors/woocommerce/sync/order-import.ts:1', // storefront import: records the coupon part
    'lib/connectors/woocommerce/sync/order-unpaid-rewrite.ts:1', // unpaid rewrite: records the coupon part
    'lib/domain/sales/order-creation.ts:1', // the create, on lines its caller built: the line type requires the coupon part (next test)
    'lib/domain/sales/shipment-service.ts:1', // shipment lines, not sales order lines
  ], 'a new sales_order_lines writer: decide its coupon_discount_amount (0 unless it is a storefront import) and list it here')
})

test('manual create, edit-created, exchange and clone lines write couponDiscountAmount 0', () => {
  const sales = sources.find((s) => s.path === 'app/actions/sales.ts')!.text
  assert.ok(sales.includes('const lines = lineData.map((l) => ({ ...l, couponDiscountAmount: 0 }))'), 'createSalesOrder')
  assert.match(sales, /createSalesOrderInTx\(tx, \{[^}]*?data: \{[\s\S]*?\},\s*lines,\n/, 'createSalesOrder hands those lines to the create')
  assert.ok(sales.includes('markedLines.map((l) => withCarriedWording(existingLines, l)).flatMap((l, index) => (continued[index] === null ? [{ ...l, couponDiscountAmount: 0 }] : []))'), 'edit-created lines')
  assert.ok(sales.includes('data: { orderId, ...line, couponDiscountAmount: 0, exchangeForRefundId: context.refundId }'), 'exchange lines')
  assert.match(sales, /discountAmount: l\.discountAmount,\s*couponDiscountAmount: 0,\s*taxRateId: l\.taxRateId \? \(cloneRates/, 'clone lines')
})

test('the shared create takes the coupon part from its caller, whose line type requires it, neither null nor left out', () => {
  const creation = sources.find((s) => s.path === 'lib/domain/sales/order-creation.ts')!.text
  assert.match(creation, /export type NewOrderLine = Prisma\.SalesOrderLineUncheckedCreateWithoutOrderInput & \{\n\s*couponDiscountAmount: NonNullable<Prisma\.SalesOrderLineUncheckedCreateWithoutOrderInput\['couponDiscountAmount'\]>\n\}/)
  assert.match(creation, /\n  lines: NewOrderLine\[\]\n/)
  // The gift card mark is added by spreading the line, so the coupon part goes with it.
  // Only a webshop order says its lines' gift card marks are decided (from its frozen quote); every other one takes the product's mark.
  const sales = sources.find((s) => s.path === 'app/actions/sales.ts')!.text
  assert.match(creation, /const lines = write\.giftCardDecided \? write\.lines : await withProductGiftCardMark\(tx, write\.lines\)\n/)
  assert.doesNotMatch(sales, /giftCardDecided/)
  assert.match(creation, /lines: \{ create: lines \},/)
  // The same for the type checker (tsc reads the tests): this stops compiling if the field becomes optional or nullable.
  const required: undefined extends NewOrderWrite['lines'][number]['couponDiscountAmount'] ? never : null extends NewOrderWrite['lines'][number]['couponDiscountAmount'] ? never : true = true
  assert.ok(required)
})

test('import and unpaid rewrite record the coupon part; the column defaults to 0 for any writer not listed', () => {
  assert.match(readFileSync('lib/connectors/woocommerce/sync/order-import.ts', 'utf8'), /couponDiscountAmount: l\.discountAmount/)
  assert.match(readFileSync('lib/connectors/woocommerce/sync/order-unpaid-rewrite.ts', 'utf8'), /couponDiscountAmount: m\.discountAmount/)
  assert.match(readFileSync('prisma/schema.prisma', 'utf8'), /couponDiscountAmount Decimal\? @default\(0\)/)
})

test('line updaters that set a discount: the order edit (which clamps) and the unpaid rewrite the coupon part', () => {
  const updaters = sources
    .filter(({ path, text }) => !path.includes('/generated/') && /salesOrderLine\.update(Many)?\([^]{0,400}?(?:[Dd]iscount|\.\.\.data\b)/.test(text))
    .map((s) => s.path)
    .sort()
  assert.deepEqual(updaters, ['app/actions/sales.ts', 'lib/connectors/woocommerce/sync/order-unpaid-rewrite.ts']) // the rewrite records the coupon part afresh
  const sales = sources.find((s) => s.path === 'app/actions/sales.ts')!.text
  assert.ok(sales.includes('clampCouponDiscountAmount(previous?.couponDiscountAmount'))
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

test('an edit clamps the recorded coupon part to the line discount; it never grows', () => {
  assert.equal(clampCouponDiscountAmount(10, 5), 5)
  assert.equal(clampCouponDiscountAmount('10.0000', 8), 8)
  assert.equal(clampCouponDiscountAmount(10, 0), 0, 'coupon gone -> 0')
  assert.equal(clampCouponDiscountAmount(10, null), 0)
  assert.equal(clampCouponDiscountAmount(3, 8), undefined, 'a hand discount on top never raises it')
  assert.equal(clampCouponDiscountAmount(0, 5), undefined)
  assert.equal(clampCouponDiscountAmount(null, 5), undefined, 'legacy NULL with a discount stays NULL')
  assert.equal(clampCouponDiscountAmount(null, 0), 0)
})

test('the credit note takes the STORED share when the conditional store loses', async () => {
  const stored = new Map<string, string | null>([['rl1', '4.0000'], ['rl2', null]])
  const client = {
    salesOrderRefundLine: {
      async updateMany({ where, data }: { where: { id: string; couponDiscountShare: null }; data: { couponDiscountShare: string } }) {
        if (stored.get(where.id) !== null) return { count: 0 } // a concurrent attempt stored first: this write loses
        stored.set(where.id, data.couponDiscountShare)
        return { count: 1 }
      },
      async findMany({ where }: { where: { id: { in: string[] } } }) {
        return where.id.in.map((id) => ({ id, couponDiscountShare: stored.get(id) ?? null }))
      },
    },
  }
  const plan: RefundCouponSharePlan = {
    shares: new Map([['rl1', toDecimal('4.5')], ['rl2', toDecimal('1.25')]]),
    toStore: new Map([['rl1', toDecimal('4.5')], ['rl2', toDecimal('1.25')]]),
    earlierToStore: new Map(),
  }
  const shares = await storeAndReadRefundCouponShares(client, plan)
  assert.equal(shares.get('rl1')!.toFixed(4), '4.0000', 'lost store: the stored amount wins')
  assert.equal(shares.get('rl2')!.toFixed(4), '1.2500', 'won store: the written amount')
  assert.equal(stored.get('rl1'), '4.0000')

  stored.set('rl3', '0.0000')
  const zero = await storeAndReadRefundCouponShares(client, { shares: new Map([['rl3', toDecimal('2')]]), toStore: new Map([['rl3', toDecimal('2')]]), earlierToStore: new Map() })
  assert.equal(zero.has('rl3'), false, 'stored 0 = decided, nothing handed back')
})
