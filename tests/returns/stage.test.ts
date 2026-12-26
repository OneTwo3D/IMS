import assert from 'node:assert/strict'
import test from 'node:test'

import { toDecimal } from '@/lib/domain/math/decimal'
import { deriveReturnCaseStage, type StageFacts, type StageLineFacts } from '@/lib/domain/returns/stage'

const d = toDecimal

function line(over: Partial<Record<keyof StageLineFacts, unknown>> = {}): StageLineFacts {
  const base = { route: 'RETURN', approvedQty: 2, stoppedQty: 0, refundedQty: 0, receivedQty: 0, scrappedQty: 0, notArrivedQty: 0, payBeforeGoods: false, nothingToPay: false, ...over }
  return {
    route: base.route as StageLineFacts['route'],
    approvedQty: d(base.approvedQty as number),
    stoppedQty: d(base.stoppedQty as number),
    refundedQty: d(base.refundedQty as number),
    receivedQty: d(base.receivedQty as number),
    scrappedQty: d(base.scrappedQty as number),
    notArrivedQty: d(base.notArrivedQty as number),
    payBeforeGoods: base.payBeforeGoods as boolean,
    nothingToPay: base.nothingToPay as boolean,
  }
}

function facts(over: Partial<StageFacts> = {}): StageFacts {
  return { decided: true, rejected: false, withdrawn: false, openQuestion: false, replaced: false, notCharged: false, lines: [], amountsOutstanding: false, refunds: [], ...over }
}

const stageOf = (value: StageFacts) => {
  const result = deriveReturnCaseStage(value)
  return result.outcome ? `${result.stage}:${result.outcome}` : result.stage
}

const paid = { paid: true }
const unpaid = { paid: false }

const TABLE: ReadonlyArray<[string, StageFacts, string]> = [
  ['not decided', facts({ decided: false, lines: [line({ route: null, approvedQty: 0 })] }), 'TO_DECIDE'],
  ['open question on a decided case', facts({ openQuestion: true, lines: [line({ route: 'CANCEL' })] }), 'TO_DECIDE'],
  ['rejected', facts({ rejected: true, lines: [line({ approvedQty: 0 })], amountsOutstanding: true }), 'CLOSED:REJECTED'],
  ['withdrawn before a decision', facts({ decided: false, withdrawn: true, lines: [line({ route: null, approvedQty: 0 })] }), 'CLOSED:WITHDRAWN_BY_CUSTOMER'],
  ['withdrawn after approval', facts({ withdrawn: true, lines: [line({ route: 'CANCEL' })] }), 'CLOSED:WITHDRAWN_BY_CUSTOMER'],
  ['cancel not stopped', facts({ lines: [line({ route: 'CANCEL' })] }), 'STOPPING'],
  ['cancel partly stopped', facts({ lines: [line({ route: 'CANCEL', stoppedQty: 1 })] }), 'STOPPING'],
  ['mixed: stopping first, before a payable return', facts({ lines: [line({ route: 'CANCEL' }), line({ receivedQty: 2 })] }), 'STOPPING'],
  ['stopping wins over an unpaid refund', facts({ lines: [line({ route: 'CANCEL' })], refunds: [unpaid] }), 'STOPPING'],
  ['cancel stopped, not refunded', facts({ lines: [line({ route: 'CANCEL', stoppedQty: 2 })] }), 'REFUND_DUE'],
  ['cancel refunded and paid', facts({ lines: [line({ route: 'CANCEL', refundedQty: 2 })], refunds: [paid] }), 'CLOSED:REFUNDED'],
  ['cancel refunded, not paid', facts({ lines: [line({ route: 'CANCEL', stoppedQty: 2, refundedQty: 2 })], refunds: [unpaid] }), 'REFUND_DUE'],
  ['return, nothing arrived', facts({ lines: [line()] }), 'WAITING_GOODS'],
  ['return, part arrived: that part is payable', facts({ lines: [line({ receivedQty: 1 })] }), 'REFUND_DUE'],
  ['return, part arrived and paid', facts({ lines: [line({ receivedQty: 1, refundedQty: 1 })], refunds: [paid] }), 'WAITING_GOODS'],
  ['return, all arrived', facts({ lines: [line({ receivedQty: 2 })] }), 'REFUND_DUE'],
  ['return, scrapped counts as arrived', facts({ lines: [line({ scrappedQty: 2 })] }), 'REFUND_DUE'],
  ['return, arrived and paid', facts({ lines: [line({ receivedQty: 2, refundedQty: 2 })], refunds: [paid] }), 'CLOSED:REFUNDED'],
  ['return, pay before the goods', facts({ lines: [line({ payBeforeGoods: true })] }), 'REFUND_DUE'],
  ['return, paid before the goods', facts({ lines: [line({ payBeforeGoods: true, refundedQty: 2 })], refunds: [paid] }), 'WAITING_GOODS'],
  ['return, never arrived, no refund', facts({ lines: [line({ notArrivedQty: 2 })] }), 'CLOSED:NO_REFUND'],
  ['return, one arrived and paid, one never arrived', facts({ lines: [line({ receivedQty: 1, notArrivedQty: 1, refundedQty: 1 })], refunds: [paid] }), 'CLOSED:REFUNDED'],
  ['refund only', facts({ amountsOutstanding: true }), 'REFUND_DUE'],
  ['refund only, unpaid refund', facts({ refunds: [unpaid] }), 'REFUND_DUE'],
  ['an amount waits for the goods it belongs to', facts({ lines: [line()], amountsOutstanding: true }), 'WAITING_GOODS'],
  ['an amount left after the goods', facts({ lines: [line({ receivedQty: 2, refundedQty: 2 })], amountsOutstanding: true, refunds: [paid] }), 'REFUND_DUE'],
  ['replaced: nothing payable', facts({ replaced: true, lines: [line({ receivedQty: 2 })] }), 'CLOSED:REPLACED'],
  ['replaced but goods still awaited', facts({ replaced: true, lines: [line()] }), 'WAITING_GOODS'],
  ['nothing to pay: stopped cancel', facts({ lines: [line({ route: 'CANCEL', stoppedQty: 2, nothingToPay: true })] }), 'CLOSED:NO_REFUND'],
  ['nothing to pay: arrived return', facts({ lines: [line({ receivedQty: 2, nothingToPay: true })] }), 'CLOSED:NO_REFUND'],
  ['nothing to pay: goods still awaited', facts({ lines: [line({ payBeforeGoods: true, nothingToPay: true })] }), 'WAITING_GOODS'],
  ['not charged', facts({ notCharged: true, lines: [line({ route: 'CANCEL', stoppedQty: 2 })] }), 'CLOSED:NOT_CHARGED'],
  ['approved with nothing on the line and no amount', facts({ lines: [line({ route: null, approvedQty: 0 })] }), 'CLOSED:NO_REFUND'],
]

test('each history of facts gives the stage and outcome of the plan', () => {
  for (const [name, value, expected] of TABLE) assert.equal(stageOf(value), expected, name)
})

test('every combination of line facts gives exactly one stage, and an outcome exactly when closed', () => {
  const quantities = [0, 1, 2]
  const stages = new Set(['TO_DECIDE', 'STOPPING', 'REFUND_DUE', 'WAITING_GOODS', 'CLOSED'])
  const seen = new Set<string>()
  let count = 0
  for (const route of ['CANCEL', 'RETURN', null]) for (const approvedQty of quantities) for (const stoppedQty of quantities)
    for (const refundedQty of quantities) for (const receivedQty of quantities) for (const scrappedQty of [0, 1])
      for (const notArrivedQty of quantities) for (const payBeforeGoods of [false, true]) for (const decided of [false, true])
        for (const rejected of [false, true]) for (const withdrawn of [false, true]) {
          const value = facts({ decided, rejected, withdrawn, lines: [line({ route, approvedQty, stoppedQty, refundedQty, receivedQty, scrappedQty, notArrivedQty, payBeforeGoods })] })
          const result = deriveReturnCaseStage(value)
          count += 1
          seen.add(result.stage)
          assert.ok(stages.has(result.stage))
          assert.equal(result.outcome !== null, result.stage === 'CLOSED')
          // The order of the stages, restated from the facts.
          if (!decided && !rejected && !withdrawn) assert.equal(result.stage, 'TO_DECIDE')
          else if (!rejected && !withdrawn && route === 'CANCEL' && approvedQty > Math.max(stoppedQty, refundedQty)) assert.equal(result.stage, 'STOPPING')
          else assert.notEqual(result.stage, 'TO_DECIDE')
        }
  assert.ok(count > 10_000)
  assert.equal(seen.size, 5)
})
