import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LINE_CARDS, TOUCH } from '../../components/sales/so-detail-layout.ts'

const DETAIL = readFileSync('app/(dashboard)/sales/[id]/so-detail-client.tsx', 'utf8')
const LINES = DETAIL.slice(DETAIL.indexOf('{/* Lines table */}'), DETAIL.indexOf('{/* SO-to-PO pegging */}'))

test('the line items are one set of elements, restyled as cards below 1024 px, every field labelled', () => {
  assert.equal(LINES.match(/<Table /g)?.length, 1)
  const fields = LINES.match(/<TableCell[^\n]*\$\{LINE_CARDS\.field\}/g) ?? []
  assert.ok(fields.length >= 14, String(fields.length))
  for (const cell of fields) assert.match(cell, /data-label=/)
  assert.match(LINE_CARDS.field, /max-lg:before:content-\[attr\(data-label\)\]/)
  assert.match(LINE_CARDS.header, /max-lg:hidden/)
  // Every totals cell takes part in the full-width block.
  const cells = LINES.match(/<td [^\n]*/g) ?? []
  assert.ok(cells.length > 0)
  for (const cell of cells) assert.match(cell, /LINE_CARDS\.total(Label|Value)/)
})

test('the header information is one column on a phone: a span applies only where there are two columns', () => {
  assert.doesNotMatch(DETAIL, /className="(sm:)?col-span-2"/)
})

test('workflow buttons are 40 px high on touch and small screens', () => {
  assert.equal(TOUCH, 'max-lg:h-10 pointer-coarse:h-10')
})

test('Reopen for repack is only in the shipment options menu, destructive, with the same confirmation and rule', () => {
  const menu = readFileSync('components/sales/shipment-options-menu.tsx', 'utf8')
  assert.match(menu, /<DropdownMenuItem variant="destructive"[\s\S]{0,200}onClick=\{onReopen\}[\s\S]{0,200}Reopen for repack/)
  assert.match(DETAIL, /\{repackControls\.includes\('reopen'\) && \(\s*<ShipmentOptionsMenu [^\n]*onReopen=\{\(\) => handleReopenForRepack\(s\.id, s\.status\)\}/)
  assert.match(DETAIL, /function handleReopenForRepack\([\s\S]{0,120}window\.confirm\(/)
})
