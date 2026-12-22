import assert from 'node:assert/strict'
import test from 'node:test'

import { assertProductionCronSecretConfigured, MIN_CRON_SECRET_LENGTH } from '@/lib/cron-secret-validation'
import { assertBootNotStoppedByCronSecret } from '@/tests/helpers/built-server-cron-secret'

/** The message production really raises, so a reworded refusal cannot slip past the helper. */
function refusalFor(secret: string | undefined): string {
  try {
    assertProductionCronSecretConfigured({ NODE_ENV: 'production', CRON_SECRET: secret })
  } catch (error) {
    return `An error occurred while loading instrumentation hook: ${(error as Error).message}`
  }
  throw new Error('expected production to refuse this CRON_SECRET')
}

test('a missing or short CRON_SECRET in a built-server log is named as the cause', () => {
  for (const secret of [undefined, 'x'.repeat(MIN_CRON_SECRET_LENGTH - 1)]) {
    assert.throws(
      () => assertBootNotStoppedByCronSecret(refusalFor(secret)),
      new RegExp(`CRON_SECRET to at least ${MIN_CRON_SECRET_LENGTH} characters`),
    )
  }
})

test('a log without that refusal passes through to the assertions on the subject', () => {
  assert.doesNotThrow(() => assertBootNotStoppedByCronSecret('DatabaseUrlSchemaConflictError: refused'))
})

test('the built-server check asks before it reads the log for its own subject', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('./db/startup-option-verdict-across-bundles.test.ts', import.meta.url), 'utf8')
  assert.match(source, /await drain\(\)\n  \}\n  assertBootNotStoppedByCronSecret\(stderr\)\n  return \{ status, stderr, reached \}/)
})
