import assert from 'node:assert/strict'
import test from 'node:test'
import { computeMixedScope, nonNegativeKeepingTotal, type ComputeMixedScopeInput, type MixedScope, type ScopeLineInput } from '../lib/domain/wms/mixed-scope.ts'
import { checkMixedPartTotals, mixedPartTotalRefusal } from '../lib/domain/wms/mixed-part-total-guard.ts'
import { buildPushInput, type WmsPushCandidate } from '../lib/domain/wms/order-push-sweep.ts'

/**
 * MONEY GUARD FOR A MIXED-WAREHOUSE PART: the part's payload adds up to the part total the scope computed, to the penny; the parts across ALL the warehouses add up to the
 * order; a mismatch refuses the part before anything is claimed. Remainder pennies go to the largest remainder (ties: the lower index), so the split is deterministic.
 */
const W = 'wh-wms'
const A = 'wh-a'
const B = 'wh-b'

function line(id: string, over: Partial<ScopeLineInput> = {}): ScopeLineInput {
  return { lineId: id, sku: `SKU-${id}`, description: `Line ${id}`, orderedQty: 1, refundedQty: 0, netMinor: 1000, vatMinor: 200, requirements: [{ productId: `p-${id}`, perUnit: '1' }], isFee: false, ...over }
}
const alloc = (lineId: string, warehouseId: string, qty: number) => ({ lineId, productId: `p-${lineId}`, warehouseId, qty: String(qty) })

function mixed(input: Partial<ComputeMixedScopeInput> & Pick<ComputeMixedScopeInput, 'lines' | 'allocations'>): Extract<MixedScope, { mode: 'MIXED' }> {
  const scope = computeMixedScope({ wmsWarehouseId: W, shipments: [], money: { discountMinor: 0, shippingMinor: 0, totalVatMinor: 0 }, minorFactor: 100, ...input })
  assert.equal(scope.mode, 'MIXED')
  if (scope.mode !== 'MIXED') throw new Error('not mixed')
  return scope
}
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const payloadOf = (scope: Extract<MixedScope, { mode: 'MIXED' }>) => ({ lines: scope.lines, shippingExVat: scope.shippingMinor / 100, discountExVat: scope.discountMinor / 100, totalVat: scope.vatMinor / 100 })

test('the stage order: 50 + 15 net, 6 shipping, 5 discount, 13.20 VAT: discount 3.85 / 1.15, the discount VAT goes with the discount, the parts add up to 79.20', () => {
  const scope = mixed({
    lines: [line('a', { orderedQty: 2, netMinor: 2000, vatMinor: 400 }), line('b', { netMinor: 3000, vatMinor: 600 }), line('c', { orderedQty: 3, netMinor: 1500, vatMinor: 300 })],
    allocations: [alloc('a', W, 2), alloc('b', W, 1), alloc('c', A, 3)],
    money: { discountMinor: 500, shippingMinor: 600, totalVatMinor: 1320 },
  })
  assert.equal(scope.discountMinor, 385)
  assert.equal(scope.shippingMinor, 600)
  // line VAT 10.00 less the 0.77 VAT of its discount share, plus the 1.20 VAT of the shipping. (The old rule put the 0.20 left over on the shipping part: 10.20 here and 3.00 on the other part.)
  assert.equal(scope.vatMinor, 1043)
  assert.deepEqual(scope.reconciliation?.partTotalsMinor, [6258, 1662])
  assert.equal(scope.reconciliation?.expectedTotalMinor, 7920)
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('VAT of the discount follows the discount: with no discount the old rule stands exactly (residual VAT rides with the shipping)', () => {
  const scope = mixed({
    lines: [line('a'), line('b')], allocations: [alloc('a', W, 1), alloc('b', A, 1)],
    money: { discountMinor: 0, shippingMinor: 500, totalVatMinor: 500 },
  })
  assert.equal(scope.vatMinor, 300)
  assert.equal(scope.shippingMinor, 500)
  assert.deepEqual(scope.reconciliation?.partTotalsMinor, [1000 + 300 + 500, 1200])
})

test('a discount with no shipping: the VAT reduction is shared by the discount, not dumped on one part (the old rule clamped it away and the parts no longer added up)', () => {
  // net 100.00 over two parts of 10.00 and 90.00, 20% VAT, a 50.00 discount: order VAT = 20% of 50.00 = 10.00.
  const scope = mixed({
    lines: [line('a', { netMinor: 1000, vatMinor: 200 }), line('b', { netMinor: 9000, vatMinor: 1800 })],
    allocations: [alloc('a', W, 1), alloc('b', A, 1)],
    money: { discountMinor: 5000, shippingMinor: 0, totalVatMinor: 1000 },
  })
  assert.equal(scope.discountMinor, 500)
  assert.equal(scope.vatMinor, 100)
  assert.deepEqual(scope.reconciliation?.partTotalsMinor, [1000 + 100 - 500, 9000 + 900 - 4500])
  assert.equal(sum(scope.reconciliation!.partTotalsMinor), 6000)
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('3-way split: one 1.00 line over three warehouses and a 1.00 discount: nets 0.34 / 0.33 / 0.33, discount 0.34 / 0.33 / 0.33, the parts add up exactly', () => {
  const lines = [line('a', { orderedQty: 3, netMinor: 100, vatMinor: 20, requirements: [{ productId: 'p-a', perUnit: '1' }] })]
  const allocations = [alloc('a', W, 1), alloc('a', A, 1), alloc('a', B, 1)]
  const scope = mixed({ lines, allocations, money: { discountMinor: 100, shippingMinor: 0, totalVatMinor: 20 } })
  // net 34/33/33 (the first part, then the others in id order, wins the remainder), discount 34/33/33, VAT 7/7/6 less its discount VAT
  assert.equal(scope.lines[0].unitPriceExVat * 100, 34)
  assert.equal(scope.discountMinor, 34)
  const totals = scope.reconciliation!.partTotalsMinor
  assert.equal(totals.length, 3)
  assert.equal(sum(totals), 20)
  assert.equal(scope.reconciliation!.expectedTotalMinor, 20)
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('odd pennies: a 0.05 discount over 0.50 / 0.50 nets gives 0.03 to the first part and 0.02 to the other (the tie goes to the lower index)', () => {
  const scope = mixed({
    lines: [line('a', { netMinor: 50, vatMinor: 0 }), line('b', { netMinor: 50, vatMinor: 0 })], allocations: [alloc('a', W, 1), alloc('b', A, 1)],
    money: { discountMinor: 5, shippingMinor: 0, totalVatMinor: 0 },
  })
  assert.equal(scope.discountMinor, 3)
  assert.deepEqual(scope.reconciliation?.partTotalsMinor, [47, 48])
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('100% discount: every part is worth its VAT-free zero, and the parts still add up', () => {
  const scope = mixed({
    lines: [line('a', { netMinor: 1000, vatMinor: 0 }), line('b', { netMinor: 3000, vatMinor: 0 })], allocations: [alloc('a', W, 1), alloc('b', A, 1)],
    money: { discountMinor: 4000, shippingMinor: 0, totalVatMinor: 0 },
  })
  assert.equal(scope.discountMinor, 1000)
  assert.deepEqual(scope.reconciliation?.partTotalsMinor, [0, 0])
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('100% discount on a VAT order: the VAT goes with the discount and every part is worth 0', () => {
  const scope = mixed({
    lines: [line('a', { netMinor: 1000, vatMinor: 200 }), line('b', { netMinor: 3000, vatMinor: 600 })], allocations: [alloc('a', W, 1), alloc('b', A, 1)],
    money: { discountMinor: 4000, shippingMinor: 0, totalVatMinor: 0 },
  })
  assert.equal(scope.vatMinor, 0)
  assert.deepEqual(scope.reconciliation?.partTotalsMinor, [0, 0])
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('zero-VAT lines: no VAT on any part, shipping rides with the first part', () => {
  const scope = mixed({
    lines: [line('a', { netMinor: 1000, vatMinor: 0 }), line('b', { netMinor: 2000, vatMinor: 0 })], allocations: [alloc('a', W, 1), alloc('b', A, 1)],
    money: { discountMinor: 0, shippingMinor: 495, totalVatMinor: 0 },
  })
  assert.equal(scope.vatMinor, 0)
  assert.deepEqual(scope.reconciliation?.partTotalsMinor, [1495, 2000])
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('shipping on the part vs not: once another warehouse has shipped it carries the shipping, so this part sends none and the split still adds up', () => {
  const base = {
    lines: [line('a'), line('b')], allocations: [alloc('a', W, 1), alloc('b', A, 1)],
    money: { discountMinor: 0, shippingMinor: 600, totalVatMinor: 520 },
  }
  const carried = mixed(base)
  assert.equal(carried.shippingMinor, 600)
  assert.equal(carried.reconciliation?.carriedElsewhereMinor, 0)
  assert.equal(sum(carried.reconciliation!.partTotalsMinor) + carried.reconciliation!.carriedElsewhereMinor, carried.reconciliation!.expectedTotalMinor)
  const elsewhere = mixed({ ...base, shipments: [{ id: 's1', warehouseId: A, status: 'SHIPPED' }] })
  assert.equal(elsewhere.shippingMinor, 0)
  assert.equal(elsewhere.vatMinor, 200)
  assert.equal(elsewhere.reconciliation?.carriedElsewhereMinor, 600 + 120)
  assert.equal(sum(elsewhere.reconciliation!.partTotalsMinor) + elsewhere.reconciliation!.carriedElsewhereMinor, elsewhere.reconciliation!.expectedTotalMinor)
  assert.equal(checkMixedPartTotals(elsewhere, payloadOf(elsewhere), 100).ok, true)
})

test('refunded units belong to no part: they are left out of the order the parts add up to', () => {
  const scope = mixed({
    lines: [line('a', { orderedQty: 3, netMinor: 3000, vatMinor: 600, refundedQty: 1 }), line('b')], allocations: [alloc('a', W, 1), alloc('a', A, 1), alloc('b', A, 1)],
    money: { discountMinor: 0, shippingMinor: 0, totalVatMinor: 800 },
  })
  assert.equal(scope.reconciliation?.expectedTotalMinor, 2000 + 400 + 1000 + 200)
  assert.equal(sum(scope.reconciliation!.partTotalsMinor), 3600)
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('property: for many splits (odd pennies, 1-3 warehouses, discounts to 100%, shipping carried or not) the guard passes and the parts add up exactly', () => {
  let seed = 12345
  // mulberry32: a small deterministic generator with no low-bit patterns
  const rnd = (n: number) => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n) }
  let checked = 0
  let refused = 0
  for (let round = 0; round < 400; round += 1) {
    const lineCount = 1 + rnd(3)
    const lines: ScopeLineInput[] = []
    const allocations: ReturnType<typeof alloc>[] = []
    const others = [A, B]
    // One VAT rate for the whole order (20% or none), as a storefront order has.
    const rate = rnd(4) === 0 ? 0 : 0.2
    let net = 0
    for (let i = 0; i < lineCount; i += 1) {
      const ordered = 1 + rnd(4)
      const netMinor = 1 + rnd(20000)
      net += netMinor
      lines.push(line(`l${i}`, { orderedQty: ordered, netMinor, vatMinor: Math.round(netMinor * rate) }))
      let left = ordered
      for (const wh of [W, ...others]) {
        const qty = wh === others[1] ? left : rnd(left + 1)
        if (qty > 0) allocations.push(alloc(`l${i}`, wh, qty))
        left -= qty
      }
    }
    if (!allocations.some((a) => a.warehouseId === W) || !allocations.some((a) => a.warehouseId !== W)) continue
    const discountMinor = rnd(4) === 0 ? 0 : rnd(4) === 0 ? net : rnd(net + 1)
    const shippingMinor = rnd(2) === 0 ? 0 : rnd(2000)
    // Order VAT is the VAT of the discounted goods and the shipping at 20%, as the storefront records it.
    const totalVatMinor = Math.round((net - discountMinor + shippingMinor) * rate)
    const shipments = rnd(3) === 0 ? [{ id: 's', warehouseId: A, status: 'SHIPPED' }] : []
    const scope = computeMixedScope({ wmsWarehouseId: W, lines, allocations, shipments, money: { discountMinor, shippingMinor, totalVatMinor }, minorFactor: 100 })
    if (scope.mode !== 'MIXED') continue
    const rec = scope.reconciliation!
    const verdict = checkMixedPartTotals(scope, payloadOf(scope), 100)
    // Only a split that clamps (a part can never carry a negative VAT, or more discount than net) may fail, and then it fails LOUDLY, never by a silent penny.
    if (!verdict.ok) {
      assert.equal(verdict.code, 'SPLIT_TOTAL')
      refused += 1
      continue
    }
    checked += 1
    assert.equal(sum(rec.partTotalsMinor) + rec.carriedElsewhereMinor, rec.expectedTotalMinor, `round ${round}`)
    assert.ok(Math.abs(payloadOf(scope).lines.reduce((s, l) => s + l.quantity * l.unitPriceExVat * 100, 0) - Math.round(payloadOf(scope).lines.reduce((s, l) => s + l.quantity * l.unitPriceExVat * 100, 0))) < 1e-6, 'line nets are whole pence')
  }
  assert.ok(checked > 100, 'the property is not vacuous')
  assert.equal(refused, 0, 'a consistent order is never refused')
})

test('PART_TOTAL: a payload one penny off the part total is refused, whichever figure is off', () => {
  const scope = mixed({ lines: [line('a'), line('b')], allocations: [alloc('a', W, 1), alloc('b', A, 1)], money: { discountMinor: 100, shippingMinor: 500, totalVatMinor: 500 } })
  const good = payloadOf(scope)
  assert.equal(checkMixedPartTotals(scope, good, 100).ok, true)
  for (const bad of [
    { ...good, shippingExVat: good.shippingExVat + 0.01 },
    { ...good, discountExVat: good.discountExVat - 0.01 },
    { ...good, totalVat: good.totalVat + 0.01 },
    { ...good, lines: [{ ...good.lines[0], unitPriceExVat: good.lines[0].unitPriceExVat - 0.01 }] },
  ]) {
    const verdict = checkMixedPartTotals(scope, bad, 100, 'GBP')
    assert.equal(verdict.ok, false)
    if (!verdict.ok) {
      assert.equal(verdict.code, 'PART_TOTAL')
      assert.equal(verdict.driftMinor, 1)
      assert.match(mixedPartTotalRefusal(verdict), /^Not sent: .*Nothing was sent/)
    }
  }
})

test('SPLIT_TOTAL: a split that does not add up to the order is refused (the parts lose a penny, or a clamp drops VAT)', () => {
  const scope = mixed({ lines: [line('a'), line('b')], allocations: [alloc('a', W, 1), alloc('b', A, 1)], money: { discountMinor: 0, shippingMinor: 0, totalVatMinor: 400 } })
  const broken: MixedScope = { ...scope, reconciliation: { ...scope.reconciliation!, partTotalsMinor: [scope.reconciliation!.partTotalsMinor[0], scope.reconciliation!.partTotalsMinor[1] - 1] } }
  const verdict = checkMixedPartTotals(broken, payloadOf(scope), 100)
  assert.equal(verdict.ok, false)
  if (!verdict.ok) assert.equal(verdict.code, 'SPLIT_TOTAL')
  // A real clamp: the order's discount is larger than every net, so the parts can carry only the net and the split overshoots the order.
  const clamped = mixed({ lines: [line('a'), line('b')], allocations: [alloc('a', W, 1), alloc('b', A, 1)], money: { discountMinor: 5000, shippingMinor: 0, totalVatMinor: 0 } })
  const clampedVerdict = checkMixedPartTotals(clamped, payloadOf(clamped), 100)
  assert.equal(clampedVerdict.ok, false)
})

test('a scope with no reconciliation (rebuilt from the record), FULL and absent scopes are not judged', () => {
  const scope = mixed({ lines: [line('a'), line('b')], allocations: [alloc('a', W, 1), alloc('b', A, 1)] })
  const { reconciliation: _unused, ...recorded } = scope
  void _unused
  assert.equal(checkMixedPartTotals(recorded, { lines: [], shippingExVat: 99, discountExVat: 0, totalVat: 0 }, 100).ok, true)
  assert.equal(checkMixedPartTotals({ mode: 'FULL' }, { lines: [], shippingExVat: 99, discountExVat: 0, totalVat: 0 }, 100).ok, true)
  assert.equal(checkMixedPartTotals(undefined, { lines: [], shippingExVat: 99, discountExVat: 0, totalVat: 0 }, 100).ok, true)
})

// ---- through buildPushInput: fail closed, flag-OFF untouched ----
function candidate(): WmsPushCandidate {
  return {
    id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, currency: 'GBP', customerName: 'Jane Doe', customerEmail: 'jane@example.com', customerVatNumber: null,
    shippingAddress: { line1: '1 St', city: 'Leeds', postcode: 'LS1', country: 'GB' }, shippingService: 'Royal Mail',
    subtotalForeign: 30, shippingForeign: 5, taxForeign: 7, taxRatePercent: 20, pricesIncludeVat: false, discountAmount: 3, totalForeign: 39,
    shipFromWarehouseId: 'wh-1', pushAttempts: 0,
    lines: [
      { id: 'a', sku: 'SKU-a', qty: 1, taxForeign: 2, totalForeign: 10, description: 'Line a' },
      { id: 'b', sku: 'SKU-b', qty: 1, taxForeign: 4, totalForeign: 20, description: 'Line b' },
    ],
  }
}

test('buildPushInput: a part that adds up is built; a part whose split does not add up throws before anything is built (fail closed)', () => {
  const scope = mixed({ lines: [line('a', { vatMinor: 200 }), line('b', { netMinor: 2000, vatMinor: 400 })], allocations: [alloc('a', W, 1), alloc('b', A, 1)], money: { discountMinor: 300, shippingMinor: 500, totalVatMinor: 700 } })
  const input = buildPushInput(candidate() as never, '301', scope)
  assert.deepEqual(input.lines.map((l) => [l.sku, l.quantity]), [['SKU-a', 1]])
  assert.equal(input.shippingExVat, 5)
  const broken: MixedScope = { ...scope, reconciliation: { ...scope.reconciliation!, expectedTotalMinor: scope.reconciliation!.expectedTotalMinor + 1 } }
  assert.throws(() => buildPushInput(candidate() as never, '301', broken), /Not sent: the part of this mixed-warehouse order for the warehouse does not add up/)
  const drifted: MixedScope = { ...scope, reconciliation: { ...scope.reconciliation!, partTotalMinor: scope.reconciliation!.partTotalMinor + 1 } }
  assert.throws(() => buildPushInput(candidate() as never, '301', drifted), /does not add up/)
})

test('flag OFF is byte-identical: no scope, or a FULL scope, never reaches the guard and builds the same payload', () => {
  const off = JSON.stringify(buildPushInput(candidate() as never, '301'))
  assert.equal(JSON.stringify(buildPushInput(candidate() as never, '301', { mode: 'FULL' })), off)
  assert.equal(JSON.stringify(buildPushInput(candidate() as never, '301', undefined)), off)
})

test('nonNegativeKeepingTotal: a penny short on one part comes off the largest part, the sum is unchanged, and a negative total is left for the guard to refuse', () => {
  assert.deepEqual(nonNegativeKeepingTotal([300, -1, 5]), [299, 0, 5])
  assert.deepEqual(nonNegativeKeepingTotal([5, -1, 5]), [4, 0, 5])
  assert.deepEqual(nonNegativeKeepingTotal([1, 2, 3]), [1, 2, 3])
  assert.equal(sum(nonNegativeKeepingTotal([-4, 10, -3])), 3)
  assert.equal(sum(nonNegativeKeepingTotal([-4, 1])), -3)
})

test('a share that does not divide by the units sent (3p over 2 units) is not sent as a fractional penny: the price is rounded up and the penny goes on the discount, the part total is unchanged', () => {
  // 3p of a 4p line (4 ordered, 2 here, 2 elsewhere gives 2p); use a 3p line over 2 units all in this warehouse's part with another warehouse holding a second line.
  const scope = mixed({ lines: [line('a', { orderedQty: 2, netMinor: 3, vatMinor: 0 }), line('b')], allocations: [alloc('a', W, 2), alloc('b', A, 1)], money: { discountMinor: 0, shippingMinor: 0, totalVatMinor: 200 } })
  assert.equal(scope.lines[0].quantity, 2)
  assert.equal(scope.lines[0].unitPriceExVat, 0.02, 'whole-penny unit price (2p, not 1.5p)')
  assert.equal(scope.discountMinor, 1, 'the extra penny of 2 x 2p is taken off as discount')
  assert.equal(scope.reconciliation?.partTotalMinor, 3, 'the part is still worth 3p')
  // What the connector transmits (every figure rounded to 2 decimals) adds up to the part total.
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
  // The old fractional price (1.5p) would have been sent as 2p x 2 = 4p against a 3p part: refused by the guard on the transmitted figures.
  const fractional = { ...payloadOf(scope), lines: [{ ...scope.lines[0], unitPriceExVat: 0.015 }], discountExVat: 0 }
  const verdict = checkMixedPartTotals(scope, fractional, 100)
  assert.equal(verdict.ok, false)
  if (!verdict.ok) assert.equal(verdict.code, 'PART_TOTAL')
})

test('property: every unit price sent is a whole penny, and the part still adds up', () => {
  let seed = 99
  const rnd = (n: number) => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n) }
  for (let round = 0; round < 300; round += 1) {
    const ordered = 2 + rnd(5)
    const here = 1 + rnd(ordered - 1)
    const netMinor = 50 + rnd(5000)
    const scope = computeMixedScope({
      wmsWarehouseId: W, shipments: [], minorFactor: 100,
      lines: [line('a', { orderedQty: ordered, netMinor, vatMinor: 0 })],
      allocations: [alloc('a', W, here), alloc('a', A, ordered - here)],
      money: { discountMinor: rnd(3) === 0 ? rnd(Math.floor(netMinor / 2)) : 0, shippingMinor: 0, totalVatMinor: 0 },
    })
    if (scope.mode !== 'MIXED') continue
    for (const l of scope.lines) assert.ok(Math.abs(l.unitPriceExVat * 100 - Math.round(l.unitPriceExVat * 100)) < 1e-9, `round ${round}`)
    assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true, `round ${round}`)
  }
})

test('the discount VAT follows each part\'s own VAT content: 100.00 zero-rated here, 100.00 at 20% elsewhere, 20.00 discount, 10.00 shipping at 20%', () => {
  // order VAT = 20% of (100.00 - 10.00 discount share) + 20% of 10.00 shipping = 18.00 + 2.00 = 20.00
  const scope = mixed({
    lines: [line('a', { netMinor: 10000, vatMinor: 0 }), line('b', { netMinor: 10000, vatMinor: 2000 })], allocations: [alloc('a', W, 1), alloc('b', A, 1)],
    money: { discountMinor: 2000, shippingMinor: 1000, totalVatMinor: 2000 },
  })
  assert.equal(scope.discountMinor, 1000)
  assert.equal(scope.vatMinor, 200, 'only the shipping VAT (2.00) on the zero-rated part')
  assert.deepEqual(scope.reconciliation?.partTotalsMinor, [10000 - 1000 + 1000 + 200, 10000 - 1000 + 1800])
  assert.equal(checkMixedPartTotals(scope, payloadOf(scope), 100).ok, true)
})

test('NEGATIVE_VAT: a credit-type fee that drives the residual VAT below what the parts carry is refused, not sent as a negative VAT', () => {
  // Line VAT 4.00 in all, but the order's VAT is -1.00 (a credit-type fee line): the residual is -5.00, more than the parts can give up.
  const scope = mixed({ lines: [line('a'), line('b')], allocations: [alloc('a', W, 1), alloc('b', A, 1)], money: { discountMinor: 0, shippingMinor: 0, totalVatMinor: -100 } })
  assert.ok(scope.reconciliation!.partVatsMinor.some((vat) => vat < 0), 'a part is left with negative VAT')
  const verdict = checkMixedPartTotals(scope, payloadOf(scope), 100)
  assert.equal(verdict.ok, false)
  if (!verdict.ok) assert.equal(verdict.code, 'NEGATIVE_VAT')
  assert.throws(() => buildPushInput(candidate() as never, '301', scope), /Not sent: .*negative VAT/)
})
