import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { getPermissions, type Role } from '@/lib/permissions'

/**
 * The WooCommerce connection read behind the Integrations page. Every role with `sync` may call it;
 * only ADMIN may see any part of the consumer key or secret. Everyone else is told only whether each
 * one is set.
 */

// The read path re-encrypts a plaintext row when a key is configured; this file is about masking.
delete process.env.SETTINGS_ENCRYPTION_KEY
delete process.env.ENCRYPTION_KEY

const STORE_URL = 'https://shop.example.test'
const KEY = 'ck_aaaabbbbcccc'
const SECRET = 'cs_ddddeeeeffff'
const FINGERPRINT = 'f'.repeat(64)

let role: Role = 'ADMIN'
let rows = new Map<string, string>()

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'u1', role } }),
    requireFreshPermission: async () => ({ user: { id: 'u1', role } }),
    requireFreshAdmin: async () => ({ user: { id: 'u1', role } }),
    freshAuthFailureResult: () => null,
  },
})

mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: {
        findMany: async (args: { where: { key: { in: string[] } } }) => args.where.key.in
          .filter((key) => rows.has(key))
          .map((key) => ({ key, value: rows.get(key)! })),
      },
    },
  },
})

function connectionRows(key: string | null, secret: string | null): Map<string, string> {
  const result = new Map([
    ['wc_url', STORE_URL],
    ['woocommerce_connection_test_status', 'success'],
    ['woocommerce_connection_test_fingerprint', FINGERPRINT],
  ])
  if (key) result.set('wc_consumer_key', key)
  if (secret) result.set('wc_consumer_secret', secret)
  return result
}

async function read(as: Role) {
  role = as
  const { getShoppingConnectorCredentials } = await import('@/app/actions/shopping-sync')
  return getShoppingConnectorCredentials()
}

const NON_ADMIN_SYNC_ROLES = (['MANAGER', 'WAREHOUSE', 'FINANCE', 'READONLY', 'SUPPLIER'] as const)
  .filter((r) => getPermissions(r).has('sync'))

test('the premise: at least MANAGER holds `sync` without being ADMIN', () => {
  assert.ok(NON_ADMIN_SYNC_ROLES.includes('MANAGER'))
})

for (const nonAdmin of NON_ADMIN_SYNC_ROLES) {
  test(`${nonAdmin} gets no character of the consumer key or secret, only that they are set`, async () => {
    rows = connectionRows(KEY, SECRET)
    const result = await read(nonAdmin)
    assert.equal(result.key, '****')
    assert.equal(result.secret, '****')
    assert.equal(result.secretMasked, true)
    assert.equal(result.url, STORE_URL, 'the shop address stays visible')
    assert.equal(result.connectionTest.status, 'success')
    assert.equal(result.connectionTest.fingerprint, null, 'a digest of the credentials is not theirs either')
  })

  test(`${nonAdmin} is told when the consumer key and secret are not set`, async () => {
    rows = connectionRows(null, null)
    const result = await read(nonAdmin)
    assert.equal(result.key, '')
    assert.equal(result.secret, '')
    assert.equal(result.secretMasked, false)
  })
}

test('ADMIN still sees the first characters of each, and the test fingerprint', async () => {
  rows = connectionRows(KEY, SECRET)
  const result = await read('ADMIN')
  assert.equal(result.key, 'ck_aaaa****')
  assert.equal(result.secret, 'cs_dddd****')
  assert.equal(result.secretMasked, true)
  assert.equal(result.connectionTest.fingerprint, FINGERPRINT)
})
