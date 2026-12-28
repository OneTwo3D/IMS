import assert from 'node:assert/strict'
import test from 'node:test'
import { addMoney, toDecimal } from '@/lib/domain/math/decimal'
import { refundWouldExceedOrderTotal } from '@/lib/domain/sales/o2c-guards'
import { refundDispositionAfterDelete } from '@/lib/domain/sales/refund-delete-policy'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { isFullRefundAmount } from '@/lib/domain/sales/refund-thresholds'

/** `refundLimits` against the two calculations it replaced (copied here as they were written), on many random orders. */
let seed = 20261230
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
const money = (max: number) => (Math.floor(random() * max * 10_000) / 10_000).toFixed(4)

test('the same answers as the refund service and the delete rules gave before', () => {
  const seen = { full: 0, partial: 0, exceed: 0, zeroTotal: 0 }
  for (let run = 0; run < 20_000; run++) {
    const totalBase = random() < 0.05 ? '0' : money(500)
    const taxBase = random() < 0.1 ? null : random() < 0.05 ? money(900) : (Number(totalBase) * random() * 0.25).toFixed(4)
    const net = Math.max(0, Number(totalBase) - Number(taxBase ?? 0))
    const count = Math.floor(random() * 4)
    // Refunds that mostly stay inside the order, with the last one often landing near the total.
    const refunds = Array.from({ length: count }, (_, i) => ({
      totalBase: i === count - 1 && random() < 0.5 ? (net * (0.99 + random() * 0.02) / Math.max(1, count)).toFixed(4) : money(net / Math.max(1, count) + 1),
      totalsBasis: random() < 0.05 ? null : 'NET',
    }))
    const adding = random() < 0.5 ? Number(money(net / 2 + 1)) : Number((net - refunds.reduce((s, r) => s + Number(r.totalBase), 0) + random() * 0.03 - 0.015).toFixed(4))
    const added = random() < 0.1 ? Number(money(100)) : 0
    const limits = refundLimits({ totalBase, taxBase, storeCreditForeign: '0', storeCreditAssessment: null, fxRateToBase: '1' }, refunds)

    // The refund service, as it was: plain numbers over the stored decimals.
    const previously = refunds.reduce((sum, refund) => addMoney(sum, refund.totalBase), toDecimal(0)).toNumber()
    const netOrderTotal = Math.max(0, Number(totalBase) - Number(taxBase ?? 0))
    // ONE difference, on purpose: the service subtracted tax from the total in floating point, so an amount EXACTLY on the 1.1p ceiling was
    // decided by the float's last bit. The limit is now worked in decimals. Anywhere else the two must agree.
    const onTheCeiling = Math.abs(adding + previously - (limits.netOrderTotal + 0.011)) < 1e-9
    if (!onTheCeiling) assert.equal(limits.wouldExceed(adding), refundWouldExceedOrderTotal(adding, previously, netOrderTotal), `exceed ${run}`)
    assert.equal(limits.wouldBeFull(adding, added), isFullRefundAmount(toDecimal(previously).add(adding), netOrderTotal + added), `full ${run}`)

    // The delete rules, as they were.
    let before: 'NONE' | 'PARTIAL' | 'FULL' | null
    if (refunds.length === 0) before = 'NONE'
    else if (!refunds.every((refund) => refund.totalsBasis === 'NET')) before = null
    else {
      const difference = toDecimal(totalBase).sub(toDecimal(taxBase ?? 0))
      const orderTotal = difference.lt(0) ? toDecimal(0) : difference
      const refunded = refunds.reduce((sum, refund) => sum.add(toDecimal(refund.totalBase)), toDecimal(0))
      before = orderTotal.lte(0) ? (refunded.gte(0) ? 'FULL' : 'PARTIAL') : isFullRefundAmount(refunded, orderTotal) ? 'FULL' : 'PARTIAL'
      if (orderTotal.lte(0)) seen.zeroTotal++
    }
    assert.equal(refundDispositionAfterDelete({ orderTotalBase: totalBase, orderTaxBase: taxBase, orderStoreCreditForeign: '0', orderStoreCreditAssessment: null, orderFxRateToBase: '1', remaining: refunds }), before, `disposition ${run}`)
    if (before === 'FULL') seen.full++
    if (before === 'PARTIAL') seen.partial++
    if (limits.wouldExceed(adding)) seen.exceed++
  }
  // The comparison is only worth something if every answer was actually met.
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 100, `${name} met ${count} times`)
})
