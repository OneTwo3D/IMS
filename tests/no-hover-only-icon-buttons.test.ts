import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

/**
 * Icon buttons that cancel or edit records must not be revealed only on hover: on touch
 * screens they are invisible yet still tappable. Each must stay visible and carry an
 * aria-label.
 */
const FILES = [
  'app/(dashboard)/stock-control/transfers/transfer-list.tsx',
  'app/(dashboard)/stock-control/adjustment-history.tsx',
]

test('record action icon buttons are not hover-only and are labelled', () => {
  for (const file of FILES) {
    const src = readFileSync(file, 'utf8')
    const buttons = src.match(/<Button\b(?:(?!<\/Button>)[\s\S])*?size="icon"[\s\S]*?<\/Button>/g) ?? []
    assert.ok(buttons.length > 0, `${file}: expected icon buttons`)
    for (const tag of buttons) {
      assert.ok(!/opacity-0|invisible/.test(tag) , `${file}: hover-only icon button: ${tag.slice(0, 120)}`)
      assert.ok(/aria-label=/.test(tag), `${file}: icon button without aria-label: ${tag.slice(0, 120)}`)
    }
  }
})

test('transfer cancel actions use the confirm dialog, not a browser prompt', () => {
  const src = readFileSync(FILES[0], 'utf8')
  assert.ok(!/confirm\('Cancel/.test(src))
  assert.ok(src.includes("setConfirmKind('cancelDispatch')"))
})
