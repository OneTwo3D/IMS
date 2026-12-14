import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { BLOCKING_REASONS_END, GROUP_B_RELIEF_UNPROVED_MARKER, isReleasableWithheldRefusal } from '../../../lib/domain/accounting/allocation-debit-posting-proof.ts'

const groupB = `the ${GROUP_B_RELIEF_UNPROVED_MARKER} Allocated Inventory £40.00 for shipment S1 is CANCELLED, not SYNCED - whether those pounds moved is not established`
const a2Operator = 'the Group A2 debit journal was settled as posted by an operator typing in a document id'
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
