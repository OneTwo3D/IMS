import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  ASSERTED_ID_CLAUSE,
  ASSERTED_SETTLED_CLAUSE,
  assertedJournalRemedy,
  BLOCKING_REASONS_END,
  GROUP_B_RELIEF_UNPROVED_MARKER,
  isAssertedJournalRefusal,
  isReleasableWithheldRefusal,
  noteAfterBlockingReasonsCleared,
  unprovedJournalClause,
} from '../../../lib/domain/accounting/allocation-debit-posting-proof.ts'

const groupB = `the ${GROUP_B_RELIEF_UNPROVED_MARKER} Allocated Inventory £40.00 for shipment S1 is CANCELLED, not SYNCED - whether those pounds moved is not established`
const a2Operator = `the A2 journal this order was staged into was ${ASSERTED_SETTLED_CLAUSE} (SYNCED on an operator's assertion), so it is claimed to exist`
const crossAccount = 'shipment S2 credited account 9999, but Allocated Inventory is configured as 1210 today'
const priorUnproved = 'prior refund R1 recorded £5.00 of Allocated Inventory relief but its reversal journal is CANCELLED, not SYNCED'
const tail = `${BLOCKING_REASONS_END}. Recorded A2 debit £100.00; this refund credited Allocated Inventory £0.00.`

test('a note is releasable only when EVERY blocking reason is one the gate re-checks', () => {
  assert.equal(isReleasableWithheldRefusal(groupB + tail), true)
  assert.equal(isReleasableWithheldRefusal([a2Operator, groupB].join(' | ALSO: ') + tail), true)
  assert.equal(isReleasableWithheldRefusal(a2Operator), true, 'a bare operator note (no delimiter) is judged whole')
  assert.equal(isReleasableWithheldRefusal([groupB, crossAccount].join(' | ALSO: ') + tail), false)
  assert.equal(isReleasableWithheldRefusal([crossAccount, groupB].join(' | ALSO: ') + tail), false)
  assert.equal(isReleasableWithheldRefusal([groupB, priorUnproved].join(' | ALSO: ') + tail), false)
  assert.equal(isReleasableWithheldRefusal(crossAccount + tail), false)
})

test('the word "operator" in the figures or remedy text AFTER the reasons does not make a non-releasable note releasable', () => {
  assert.equal(isReleasableWithheldRefusal(`${crossAccount}${BLOCKING_REASONS_END}. WHAT TO DO: ask the operator to confirm`), false)
})

test('every Group B unresolved-journal reason the refund service writes carries the marker (unproved, and the expired shadow)', () => {
  const source = readFileSync(new URL('../../../lib/domain/sales/refund-service.ts', import.meta.url), 'utf8')
  const uses = source.match(/the \$\{GROUP_B_RELIEF_UNPROVED_MARKER\} Allocated Inventory/g) ?? []
  assert.ok(uses.length >= 2, `both the unproved-journal reason and the expired-shadow reason are built from the marker (found ${uses.length})`)
  assert.match(source, /is a SHADOW IMS recorded instead of sending \(the row has since expired/)
})

// ---- M1: notes written before the end marker existed ------------------------------------------------------------------------------------------------------
const legacyFigures = 'Recorded A2 debit £100.00; this refund credited Allocated Inventory £0.00.'
const fullRemedy = assertedJournalRemedy({ full: true, withheldAmount: null, openBalance: { recordedDebit: 100, relieved: 0, open: 100 } })
const partialRemedy = assertedJournalRemedy({ full: false, withheldAmount: 12, openBalance: { recordedDebit: 100, relieved: 0, open: 100 } })

test('a legacy note (no end marker) with ONE operator reason and only the known figure and remedy text is releasable', () => {
  assert.equal(isReleasableWithheldRefusal(`${a2Operator}. ${legacyFigures}. ${fullRemedy}`), true)
  assert.equal(isReleasableWithheldRefusal(`${a2Operator}. ${legacyFigures}. ${partialRemedy}`), true)
  assert.equal(isReleasableWithheldRefusal(`${a2Operator}. the refund's own lines valued £12.00 of allocated basis and NONE of it was credited, because the pounds still open on the account could not be established. ${legacyFigures}. ${fullRemedy}`), true)
  assert.equal(isReleasableWithheldRefusal(`${a2Operator}. ${legacyFigures}`), true)
})

test('a legacy note with a SECOND reason is not releasable, even though the remedy text names an operator', () => {
  const two = `${a2Operator} | ALSO: ${priorUnproved}. ${legacyFigures}. ${fullRemedy}`
  assert.equal(isReleasableWithheldRefusal(two), false)
  // The first reason alone is fine, the second (not an operator one) is what blocks; and a second operator reason does not help a reason the gate never judges either.
  assert.equal(isReleasableWithheldRefusal(`${priorUnproved}. ${legacyFigures}. ${fullRemedy}`), false, 'the remedy text names an operator, the reason does not')
})

test('a legacy note whose text after the reason is anything but the known figure and remedy text is not releasable', () => {
  assert.equal(isReleasableWithheldRefusal(`${a2Operator}. £5.00 of Allocated Inventory relief was counted against this order's A2 debit WITHOUT the journal that was to carry it being legible. ${legacyFigures}. ${fullRemedy}`), false)
  assert.equal(isReleasableWithheldRefusal(`${a2Operator}. something else an operator wrote. ${legacyFigures}. ${fullRemedy}`), false)
  assert.equal(isReleasableWithheldRefusal(`${a2Operator}. ${legacyFigures}. Call the operator.`), false)
})

// ---- L3: the exact assertion wording, not the word "operator" ---------------------------------------------------------------------------------------------
test('only the exact assertion clauses count; the word "operator" elsewhere in a reason does not', () => {
  assert.equal(isAssertedJournalRefusal('shipment S1 credited account 9999 and an operator was told'), false)
  assert.equal(isReleasableWithheldRefusal(`${crossAccount}, ask the operator${BLOCKING_REASONS_END}.`), false)
  assert.equal(isReleasableWithheldRefusal('the Group A2 debit journal was settled as posted by an operator typing in a document id'), false, 'a lower-case paraphrase is not the wording the code writes')
  assert.equal(isAssertedJournalRefusal(`prior refund R1 recorded £5.00 of Allocated Inventory relief but its reversal journal is ${unprovedJournalClause({ statuses: "SYNCED on an operator's assertion", asserted: true })} - whether it posted is not established`), true)
  assert.ok(unprovedJournalClause({ statuses: 'SYNCED', asserted: true }).includes(ASSERTED_ID_CLAUSE))
})

test('a multi-attempt reason that also names an attempt which is NOT the asserted one is not releasable (the gate would never re-check that attempt)', () => {
  const mixed = `this order has 2 Allocated Inventory reversal journal(s) recorded ${unprovedJournalClause({ statuses: "CANCELLED/SYNCED on an operator's assertion", asserted: true })}`
  assert.equal(isAssertedJournalRefusal(mixed), false)
  const allAsserted = `this order has 2 Allocated Inventory reversal journal(s) recorded ${unprovedJournalClause({ statuses: "SYNCED on an operator's assertion", asserted: true })}`
  assert.equal(isAssertedJournalRefusal(allAsserted), true)
  assert.equal(isReleasableWithheldRefusal(mixed + BLOCKING_REASONS_END + '.'), false)
})

// ---- L4: only the head is cleared -------------------------------------------------------------------------------------------------------------------------
test('clearing a note keeps the assumed-relief and cap findings and drops the remedy, the figures and the stale "none credited" sentence', () => {
  const assumed = "£5.00 of Allocated Inventory relief was counted against this order's A2 debit WITHOUT the journal that was to carry it being legible, so the open balance may be overstated as relieved by up to that much: shipment S9's £5.00 of Allocated Inventory relief was counted from its own record because the journal it names is no longer on record (retention)"
  const cap = "the refund's own lines valued £20.00 of allocated basis against an open balance of £10.00 and were capped to it"
  const none = "the refund's own lines valued £20.00 of allocated basis and NONE of it was credited, because the pounds still open on the account could not be established"
  const note = [`${a2Operator}${BLOCKING_REASONS_END}`, assumed, cap, none, legacyFigures.slice(0, -1), fullRemedy].join('. ')
  assert.equal(noteAfterBlockingReasonsCleared(note), `${assumed}. ${cap}`)
  assert.equal(noteAfterBlockingReasonsCleared(`${a2Operator}${BLOCKING_REASONS_END}. ${legacyFigures.slice(0, -1)}. ${fullRemedy}`), null, 'nothing but the figures and the remedy: nothing is kept')
  assert.equal(noteAfterBlockingReasonsCleared(`${a2Operator}. ${legacyFigures}`), null, 'a legacy note keeps nothing')
  assert.equal(noteAfterBlockingReasonsCleared(`${groupB}${BLOCKING_REASONS_END}. an operator must look at this. ${legacyFigures}`), null, 'a kept text that would be selected as a withheld refusal again is dropped')
})

test('the A2 asserted-journal reason is written with the exact clause the predicate matches', () => {
  const source = readFileSync(new URL('../../../lib/domain/accounting/allocation-debit-posting-proof.ts', import.meta.url), 'utf8')
  assert.ok(source.includes(`was ${ASSERTED_SETTLED_CLAUSE} (` + '$' + '{proof.statuses})'), 'the A2 refusal text and ASSERTED_SETTLED_CLAUSE agree')
})
