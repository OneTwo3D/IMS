import assert from 'node:assert/strict'
import test from 'node:test'
import { bomLinesDirty, resolveProductPageEditMode } from '../lib/inventory/product-page-mode'

test('edit mode needs the flag and the permission', () => {
  assert.equal(resolveProductPageEditMode(undefined, true), false)
  assert.equal(resolveProductPageEditMode('1', true), true)
  assert.equal(resolveProductPageEditMode('true', true), true)
  assert.equal(resolveProductPageEditMode(['1'], true), true)
  assert.equal(resolveProductPageEditMode('0', true), false)
  assert.equal(resolveProductPageEditMode('1', false), false)
})

test('bomLinesDirty ignores unsaved blank rows and number formatting', () => {
  const saved = [{ componentId: 'a', qty: '2' }, { componentId: 'b', qty: '1' }]
  assert.equal(bomLinesDirty(saved, [{ componentId: 'a', qty: '2.0' }, { componentId: 'b', qty: '1' }]), false)
  assert.equal(bomLinesDirty(saved, [...saved, { componentId: '', qty: '1' }]), false)
  assert.equal(bomLinesDirty(saved, [...saved, { componentId: 'c', qty: '1' }]), true)
  assert.equal(bomLinesDirty(saved, [{ componentId: 'a', qty: '3' }, saved[1]]), true)
  assert.equal(bomLinesDirty(saved, [saved[0]]), true)
  assert.equal(bomLinesDirty([], []), false)
})
