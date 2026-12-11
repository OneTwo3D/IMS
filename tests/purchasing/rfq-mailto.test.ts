import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRfqMailtoLink } from '../../lib/domain/purchasing/rfq-mailto.ts'

test('the switch-off fallback never claims an attachment and tells the operator to attach the PDF', () => {
  const link = buildRfqMailtoLink({ email: 'sales@acme.test', reference: 'PO-1', supplierName: 'Acme' })
  assert.ok(link.startsWith('mailto:sales@acme.test?'))
  const body = decodeURIComponent(link.split('body=')[1]!)
  assert.doesNotMatch(body, /please find attached/i)
  assert.match(body, /Attach the RFQ PDF downloaded from the purchase order page/)
  assert.match(decodeURIComponent(link), /PO-1/)
})
