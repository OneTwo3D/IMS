import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// The server action may have run: a request with no answer must not be reported as a failed save.
test('the new return case page does not claim a case was not saved when no answer came back', () => {
  const page = readFileSync('app/(dashboard)/sales/returns/new/new-case-client.tsx', 'utf8')
  assert.doesNotMatch(page, /could not be saved/i)
  assert.match(page, /catch \{\s*setError\('No answer came back, so IMS cannot tell whether the case was saved\./)
})
