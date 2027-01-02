import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { successDurationMs, toastOptions } from '../../lib/ui/toast-options.ts'

test('success closes by itself after a readable time; warnings and errors stay', () => {
  assert.equal(successDurationMs('Saved.'), 5000)
  assert.equal(successDurationMs('x'.repeat(100)), 7000)
  assert.equal(successDurationMs('x'.repeat(500)), 12000)
  assert.equal(toastOptions('success', 'Saved.').timeout, 5000)
  assert.equal(toastOptions('warning', 'Read this.').timeout, 0)
  assert.equal(toastOptions('error', 'No.').timeout, 0)
})

test('only an error is an alert, and no toast is hidden from a screen reader', () => {
  const component = readFileSync('components/ui/toast.tsx', 'utf8')
  assert.match(component, /role=\{toast\.type === 'error' \? 'alert' : undefined\}/)
  assert.ok(!('priority' in toastOptions('error', 'No.')), "priority 'high' would aria-hide the dismiss button")
})

test('the provider is mounted once in the dashboard layout, and the page has no browser alert left', () => {
  assert.equal(readFileSync('app/(dashboard)/layout.tsx', 'utf8').match(/<ToastProvider>/g)?.length, 1)
  assert.doesNotMatch(readFileSync('app/(dashboard)/sales/[id]/so-detail-client.tsx', 'utf8'), /\balert\(/)
})
