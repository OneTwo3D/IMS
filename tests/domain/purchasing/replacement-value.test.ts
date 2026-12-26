import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { toDecimal } from '@/lib/domain/math/decimal'
import {
  buildReplacementValueRows,
  drawFromReplacementRows,
  splitPostedAcrossRows,
  splitReceiptQuantity,
  type ReplacementRowState,
} from '@/lib/domain/purchasing/replacement-value'

const d = (value: number | string) => toDecimal(value)
const row = (id: string, qty: string, unit: string, posted: string, grir: string, replaced = '0'): ReplacementRowState => ({
  id, qty: d(qty), qtyReplaced: d(replaced), qtyCancelled: d(0), unitCostBase: d(unit), goodsUnitCostBase: null, fxRateToBase: null, fxRateSource: null,
  postedBase: d(posted), grirBase: d(grir),
})

describe('splitPostedAcrossRows', () => {
  it('rounds the running total, and the last row takes the rest', () => {
    const shares = splitPostedAcrossRows([d('33.333333'), d('33.333333'), d('33.333333')], d('100.00'), 2)
    assert.deepEqual(shares.map(String), ['33.33', '33.34', '33.33'])
  })

  it('adds up to the posted total whatever the parts round to', () => {
    const raw = [d('0.005'), d('0.005'), d('0.005'), d('0.005')]
    const shares = splitPostedAcrossRows(raw, d('0.02'), 2)
    assert.equal(shares.reduce((sum, share) => sum.add(share), d(0)).toString(), '0.02')
  })

  it('is empty for no rows', () => {
    assert.deepEqual(splitPostedAcrossRows([], d(0), 2), [])
  })
})

describe('drawFromReplacementRows', () => {
  const drawAll = (rows: ReplacementRowState[], quantities: string[]) => {
    const state = rows.map((r) => ({ ...r }))
    const out: string[] = []
    let posted = d(0)
    let grir = d(0)
    for (const quantity of quantities) {
      for (const draw of drawFromReplacementRows(state, d(quantity))) {
        const target = state.find((r) => r.id === draw.rowId)!
        target.qtyReplaced = target.qtyReplaced.add(draw.qty)
        posted = posted.add(draw.postedAmount)
        grir = grir.add(draw.grirAmount)
        out.push(`${draw.rowId}:${draw.qty}@${draw.unitCostBase}=${draw.postedAmount}`)
      }
    }
    return { out, posted: posted.toString(), grir: grir.toString() }
  }

  it('gives back an unevenly divided value to the last penny, one unit at a time', () => {
    const result = drawAll([row('a', '3', '3.333333', '10.00', '9.999999')], ['1', '1', '1'])
    assert.deepEqual(result.out, ['a:1@3.333333=3.33', 'a:1@3.333333=3.34', 'a:1@3.333333=3.33'])
    assert.equal(result.posted, '10')
    assert.equal(result.grir, '9.999999')
  })

  it('takes the rows in the order given and crosses from one into the next, in any partition', () => {
    const rows = [row('old', '1.5', '10', '15.00', '15'), row('new', '2.5', '7.77', '19.43', '19.425')]
    for (const parts of [['4'], ['1', '1', '1', '1'], ['0.0001', '3.9999'], ['2', '2']]) {
      const result = drawAll(rows, parts)
      assert.equal(result.posted, '34.43', parts.join(','))
      assert.equal(result.grir, '34.425', parts.join(','))
    }
    assert.deepEqual(drawAll(rows, ['2']).out, ['old:1.5@10=15', 'new:0.5@7.77=3.89'])
  })

  it('skips rows already replaced', () => {
    const result = drawAll([row('done', '2', '1', '2.00', '2', '2'), row('open', '2', '4', '8.00', '8', '1')], ['1'])
    assert.deepEqual(result.out, ['open:1@4=4'])
  })

  it('refuses to draw more than the rows hold', () => {
    assert.throws(() => drawFromReplacementRows([row('a', '1', '1', '1.00', '1')], d('1.0001')), /replacement value/i)
  })
})

describe('splitReceiptQuantity', () => {
  it('takes ordered units first, then replacements', () => {
    const facts = { ordinary: d(2), awaiting: d(2) }
    const split = (qty: number) => { const s = splitReceiptQuantity(facts, d(qty)); return [s.ordinary.toNumber(), s.replacement.toNumber()] }
    assert.deepEqual(split(1), [1, 0])
    assert.deepEqual(split(3), [2, 1])
    assert.deepEqual(split(4), [2, 2])
    assert.throws(() => splitReceiptQuantity(facts, d(5)), /outstanding/i)
  })
})

describe('buildReplacementValueRows', () => {
  const layer = (costLayerId: string, qty: string, unitCostBase: string, goods: string | null = null) => ({
    costLayerId, qty: d(qty), unitCostBase: d(unitCostBase), goodsUnitCostBase: goods === null ? null : d(goods), fxRateToBase: null, fxRateSource: null,
  })

  it('shares one return journal over every line and each line\'s GR/IR amount over its own rows', () => {
    const rows = buildReplacementValueRows({
      lines: [
        { returnLineId: 'r1', poLineId: 'l1', qtyReturned: d(2), consumed: [layer('a', '1', '0.335'), layer('b', '1', '0.335', '0.3')] },
        { returnLineId: 'r2', poLineId: 'l2', qtyReturned: d(1), consumed: [layer('c', '1', '0.335')] },
      ],
      journalAmount: d('1.01'),
      grirByLine: new Map([['l1', d('0.55')], ['l2', d('0.25')]]),
      poUnitCostByLine: new Map([['l1', d('0.25')], ['l2', d('0.25')]]),
    })
    assert.deepEqual(rows.map((r) => `${r.returnLineId}/${r.seq} ${r.postedBase} ${r.grirBase}`), [
      'r1/0 0.34 0.25', 'r1/1 0.33 0.3', 'r2/0 0.34 0.25',
    ])
  })

  it('gives the last row of a line any quantity the FIFO left unattributed', () => {
    const rows = buildReplacementValueRows({
      lines: [{ returnLineId: 'r1', poLineId: 'l1', qtyReturned: d(1), consumed: [layer('a', '0.9999995', '2')] }],
      journalAmount: d('2.00'),
      grirByLine: new Map([['l1', d(2)]]),
      poUnitCostByLine: new Map([['l1', d(2)]]),
    })
    assert.equal(rows[0]!.qty.toString(), '1')
  })
})
