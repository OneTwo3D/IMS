import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { poActionButtonProps, poNextAction, type PoNextActionInput } from '@/app/(dashboard)/purchase-orders/[id]/po-next-action'
import { poTimelineEvents, type PoTimelineInput } from '@/app/(dashboard)/purchase-orders/[id]/po-timeline-events'
import { fillAllRemaining, receiveQty, startReceiveLines } from '@/app/(dashboard)/purchase-orders/[id]/receive-quantities'
import { PoLineOutstanding } from '@/app/(dashboard)/purchase-orders/[id]/po-line-display'

const dir = 'app/(dashboard)/purchase-orders/[id]'
const client = readFileSync(`${dir}/po-detail-client.tsx`, 'utf8')
const dialog = readFileSync(`${dir}/receive-dialog.tsx`, 'utf8')

test('receiving starts with empty quantities; Receive all remaining fills the outstanding ones', () => {
  const lines = startReceiveLines([{ qtyRemaining: 40 }, { qtyRemaining: 2.5 }])
  assert.deepEqual(lines.map((l) => l.qtyText), ['', ''])
  assert.deepEqual(lines.map((l) => receiveQty(l.qtyText)), [0, 0])
  assert.deepEqual(fillAllRemaining(lines).map((l) => receiveQty(l.qtyText)), [40, 2.5])
  assert.equal(receiveQty('-3'), 0)
  assert.equal(receiveQty('0.5'), 0.5)
  assert.match(dialog, /startReceiveLines\(/)
  assert.match(dialog, /value=\{l\.qtyText\}/)
})

const base: PoNextActionInput = {
  status: 'DRAFT', approvalState: 'NOT_REQUIRED', canApprove: false, canCreate: true, canReceive: true,
  canBillNow: false, billOutstanding: false, hasRemaining: true,
}
const next = (over: Partial<PoNextActionInput>) => poNextAction({ ...base, ...over })

test('one next action per status and permission', () => {
  assert.equal(next({}), 'confirmSend')
  assert.equal(next({ status: 'RFQ_SENT' }), 'quoteReceived')
  assert.equal(next({ status: 'QUOTE_RECEIVED' }), 'confirmSend')
  for (const status of ['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED']) assert.equal(next({ status }), 'receive', status)
  assert.equal(next({ status: 'PO_SENT', canReceive: false, canBillNow: true }), 'bill')
  assert.equal(next({ status: 'PO_SENT', canReceive: false }), null)
  assert.equal(next({ status: 'RECEIVED', hasRemaining: false, canBillNow: true, billOutstanding: true }), 'bill')
  // Still unbilled and this user cannot bill: closing is not offered as the next step.
  assert.equal(next({ status: 'RECEIVED', hasRemaining: false, billOutstanding: true }), null)
  assert.equal(next({ status: 'INVOICED', hasRemaining: false }), 'close')
  assert.equal(next({ status: 'PARTIALLY_RETURNED' }), null)
  assert.equal(next({ status: 'CLOSED', hasRemaining: false }), null)
  assert.equal(next({ status: 'CANCELLED' }), null)
  assert.equal(next({ approvalState: 'AWAITING', canApprove: true }), 'approve')
  assert.equal(next({ approvalState: 'AWAITING' }), null)
  assert.equal(next({ canCreate: false }), null)
})

test('only the next action is drawn as primary, and on a phone it is fixed to the bottom', () => {
  assert.equal(poActionButtonProps('receive', 'receive').variant, 'default')
  assert.match(poActionButtonProps('receive', 'receive').className ?? '', /max-sm:fixed max-sm:inset-x-3 max-sm:bottom-3/)
  assert.deepEqual(poActionButtonProps('receive', 'bill'), { variant: 'outline' })
  for (const action of ['approve', 'confirmSend', 'quoteReceived', 'receive', 'bill', 'close']) {
    assert.ok(client.includes(`poActionButtonProps(next, '${action}')`), action)
  }
})

const po: PoTimelineInput = {
  createdAt: '2027-01-01T09:00:00.000Z', createdByName: 'Sam', rfqSentAt: null, approvedAt: null, approvedByName: null,
  approvalState: 'NOT_REQUIRED', poSentAt: '2027-01-02T09:00:00.000Z', receivedAt: null,
  receipts: [{ id: 'r', receivedAt: '2027-01-05T09:00:00.000Z', lines: [{ qtyReceived: 60 }] }],
  returns: [], invoices: [{ id: 'i', createdAt: '2027-01-03T09:00:00.000Z', paidAt: null }], supplierCreditNotes: [{ id: 'c', postedAt: null }],
}

test('the timeline lists only stored dates, oldest first', () => {
  const events = poTimelineEvents(po)
  assert.deepEqual(events.map((e) => [e.label, e.detail]), [
    ['Order created', 'by Sam'], ['PO sent', undefined], ['Supplier bill entered', undefined], ['Goods received', '60 units'],
  ])
  assert.ok(events.every((e) => e.at))
  assert.match(client, /<PoTimeline po=\{po\} \/>/)
})

test('outstanding is a number with a progress bar, emphasised while the order can be received', () => {
  const html = (emphasise: boolean, outstanding: number) =>
    renderToStaticMarkup(React.createElement(PoLineOutstanding, { ordered: 100, arrived: 100 - outstanding, outstanding, emphasise }))
  assert.match(html(true, 40), /40 due/)
  assert.match(html(true, 40), /bg-warning-soft/)
  assert.match(html(true, 40), /aria-label="60 of 100 received"/)
  assert.doesNotMatch(html(false, 40), /bg-warning-soft/)
  assert.doesNotMatch(html(true, 0), /due/)
})

test('order lines: no faded rows, and cards with labelled values on a phone', () => {
  assert.ok(!client.includes("? 'opacity-60' : ''"), 'an unreceived line is not drawn as disabled')
  assert.match(client, /<TableRow key=\{line\.id\} className=\{PO_LINE_ROW_CLASS\}>/)
  assert.match(client, /sm:min-w-\[800px\] max-sm:block/)
  for (const label of ['Qty', 'Outstanding', 'Expected', 'Received', 'Returned', 'Net Received']) {
    assert.ok(client.includes(`data-label="${label}"`), label)
  }
})
