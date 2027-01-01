import assert from 'node:assert/strict'
import test from 'node:test'

import { toDecimal } from '@/lib/domain/math/decimal'
import { customerStates } from '@/lib/domain/returns/customer-view'
import { RETURN_STATE_CODES, RETURN_STATE_LANGUAGES, RETURN_STATE_TEXTS, RETURN_STATE_TEXTS_WITHOUT_ADDRESS, returnStateLanguage, returnStateText } from '@/lib/domain/returns/state-text'
import type { StageFacts, StageLineFacts } from '@/lib/domain/returns/stage'

const PLACEHOLDERS = /\{[a-z]+\}/g

test('every state has a staff label and a text in all four languages, with the same placeholders', () => {
  assert.equal(RETURN_STATE_CODES.length, 13)
  assert.deepEqual(Object.keys(RETURN_STATE_TEXTS).sort(), [...RETURN_STATE_CODES].sort())
  for (const code of RETURN_STATE_CODES) {
    const texts = RETURN_STATE_TEXTS[code]
    assert.ok(texts.staff, code)
    for (const language of RETURN_STATE_LANGUAGES) {
      assert.ok(texts[language]?.length > 10, `${code}.${language}`)
      assert.deepEqual([...(texts[language].match(PLACEHOLDERS) ?? [])].sort(), [...(texts.en.match(PLACEHOLDERS) ?? [])].sort(), `${code}.${language}`)
      const filled = returnStateText(code, language, { rma: 'RMA1', amount: 'X', date: 'Y' })
      assert.ok(filled && !filled.includes('{'), `${code}.${language}`)
    }
  }
})

test('with no return address, no text points at one, in any language', () => {
  const pointsAtAddress: Record<(typeof RETURN_STATE_LANGUAGES)[number], RegExp> = { en: /below/, de: /unten/, fr: /ci-dessous/, es: /abajo/ }
  for (const code of RETURN_STATE_CODES) for (const language of RETURN_STATE_LANGUAGES) {
    const text = returnStateText(code, language, { rma: 'RMA1', amount: 'X', date: 'Y' }, { hasReturnAddress: false })!
    assert.doesNotMatch(text, pointsAtAddress[language], `${code}.${language}`)
  }
  for (const language of RETURN_STATE_LANGUAGES) {
    assert.match(RETURN_STATE_TEXTS.send_back[language], pointsAtAddress[language])
    assert.match(RETURN_STATE_TEXTS_WITHOUT_ADDRESS.send_back![language], /\{rma\}/)
  }
})

test('a text whose placeholder has no value is not shown half-filled', () => {
  assert.equal(returnStateText('refunded', 'en', { date: '1 May 2027' }), null)
  assert.equal(returnStateLanguage('de-AT'), 'de')
  assert.equal(returnStateLanguage('pl'), 'en')
})

const d = toDecimal
const lineFacts = (over: Partial<StageLineFacts>): StageLineFacts => ({
  route: 'RETURN', approvedQty: d(2), stoppedQty: d(0), refundedQty: d(0), receivedQty: d(0), scrappedQty: d(0), notArrivedQty: d(0), payBeforeGoods: false, nothingToPay: false, ...over,
})
const item = { salesOrderLineId: 'l1', sku: 'ABC-1', description: 'Widget', qty: '0' }

function states(over: {
  lines?: StageLineFacts[]; stage?: Parameters<typeof customerStates>[0]['stage']; outcome?: Parameters<typeof customerStates>[0]['outcome']
  refunds?: Parameters<typeof customerStates>[0]['refunds']; amountsOutstanding?: boolean
}) {
  const lines = over.lines ?? [lineFacts({})]
  const facts: StageFacts = { decided: true, rejected: false, withdrawn: false, openQuestion: false, replaced: false, notCharged: false, lines, amountsOutstanding: over.amountsOutstanding ?? false, refunds: [] }
  return customerStates({
    language: 'en', number: 'RMA184914', currency: 'EUR', stage: over.stage ?? 'WAITING_GOODS', outcome: over.outcome ?? null, facts,
    lines: lines.map(() => ({ item, requestedQty: d(2) })), refunds: over.refunds ?? [],
  })
}

const codes = (result: ReturnType<typeof states>) => result.map((state) => state.code)

test('the customer state follows the facts of the items', () => {
  assert.deepEqual(codes(states({ stage: 'TO_DECIDE' })), ['received'])
  assert.deepEqual(codes(states({})), ['send_back'])
  assert.match(states({})[0]!.text!, /contact us for the return address and write RMA184914 on the parcel/)
  assert.deepEqual(codes(states({ lines: [lineFacts({ receivedQty: d(1), refundedQty: d(0) })], stage: 'REFUND_DUE' })), ['partly_arrived'])
  assert.deepEqual(codes(states({ lines: [lineFacts({ receivedQty: d(2) })], stage: 'REFUND_DUE' })), ['arrived'])
  assert.deepEqual(codes(states({ lines: [lineFacts({ route: 'CANCEL' }), lineFacts({})], stage: 'STOPPING' })), ['stopping', 'send_back'])
  assert.deepEqual(codes(states({ lines: [lineFacts({ route: 'CANCEL', stoppedQty: d(2) })], stage: 'REFUND_DUE' })), ['refund_preparing'])
  assert.deepEqual(codes(states({ lines: [], amountsOutstanding: true, stage: 'REFUND_DUE' })), ['refund_preparing'])
  assert.deepEqual(codes(states({ stage: 'CLOSED', outcome: 'REJECTED' })), ['declined'])
  assert.deepEqual(codes(states({ stage: 'CLOSED', outcome: 'WITHDRAWN_BY_CUSTOMER' })), ['closed'])
  assert.deepEqual(codes(states({ stage: 'CLOSED', outcome: 'NO_REFUND' })), ['closed'])
  assert.deepEqual(codes(states({ stage: 'CLOSED', outcome: 'REPLACED' })), ['replaced'])
  assert.deepEqual(codes(states({ stage: 'CLOSED', outcome: 'NOT_CHARGED' })), ['not_charged'])
})

test('each refund is told with its own amount: money, store credit, and one still being made', () => {
  const when = new Date('2027-01-03T12:00:00Z')
  const result = states({
    stage: 'REFUND_DUE',
    lines: [lineFacts({ receivedQty: d(2), refundedQty: d(2) })],
    refunds: [
      { paid: true, paidAt: when, paidGross: d('10'), storeCredit: true },
      { paid: true, paidAt: when, paidGross: d('48.5'), storeCredit: false },
      { paid: false, paidAt: null, paidGross: null, storeCredit: false },
    ],
  })
  assert.deepEqual(codes(result), ['refunded_credit', 'refunded', 'refund_preparing'])
  assert.deepEqual(result.map((state) => state.amount), ['10.00', '48.50', null])
  assert.match(result[0]!.text!, /10\.00\u00a0€ of store credit on 3 January 2027/)
  const early = states({ lines: [lineFacts({ payBeforeGoods: true, refundedQty: d(2) })], refunds: [{ paid: true, paidAt: when, paidGross: d(20), storeCredit: false }] })
  assert.deepEqual(codes(early), ['refunded_send_back'])
  const unknown = states({ stage: 'CLOSED', outcome: 'REFUNDED', lines: [lineFacts({ receivedQty: d(2), refundedQty: d(2) })], refunds: [{ paid: true, paidAt: when, paidGross: null, storeCredit: false }] })
  assert.deepEqual([unknown[0]!.code, unknown[0]!.text, unknown[0]!.amount], ['refunded', null, null])
})
