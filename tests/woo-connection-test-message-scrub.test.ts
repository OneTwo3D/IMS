import assert from 'node:assert/strict'
import test from 'node:test'

import { recordIntegrationConnectionTest } from '@/lib/integration-connection-test-gate'

test('a WooCommerce connection test message is scrubbed before it is stored', async () => {
  const stored = new Map<string, string>()
  await recordIntegrationConnectionTest(
    'woocommerce',
    { success: false, fingerprint: 'f', message: 'Store said: bad key ck_0123456789abcdef0123456789abcdef01234567' },
    { upsert: (async (args: { create: { key: string; value: string } }) => { stored.set(args.create.key, args.create.value) }) as never },
  )
  const message = stored.get('woocommerce_connection_test_message')!
  assert.match(message, /Store said: bad key/)
  assert.doesNotMatch(message, /ck_0123/)
})
