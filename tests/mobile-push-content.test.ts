import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { orderLabel, orderValueText, safePath } from '../lib/mobile/push/content.ts'
import { readServiceAccount } from '../lib/mobile/push/service-account.ts'
import { mayReceivePushType } from '../lib/mobile/push/types.ts'
import { outboundWriteRefusal } from '../lib/security/outbound-write-grant.ts'

test('the order value: the sales page format, a real zero shown, an unknown value never', () => {
  assert.equal(orderValueText('1234.5', '£'), '£1,234.50')
  assert.equal(orderValueText('89', '€'), '89.00\u00a0€')
  assert.equal(orderValueText(0, '£'), '£0.00')
  for (const unknown of [null, undefined, '', 'NaN', 'Infinity', 'n/a', '-1'] as const) assert.equal(orderValueText(unknown, '£'), '', String(unknown))
})

test('only a path with one leading slash is passed on', () => {
  assert.equal(safePath('/sales/abc'), '/sales/abc')
  assert.equal(safePath('/sync?connector=mintsoft'), '/sync?connector=mintsoft')
  for (const bad of [null, '', 'sales', '//evil.example', '/\\evil.example', 'https://evil.example', '/a b']) assert.equal(safePath(bad), null, String(bad))
})

test('a fragment is dropped before the path is checked, and lets nothing else through', () => {
  assert.equal(safePath('/sync/exceptions#cart-checkouts'), '/sync/exceptions')
  assert.equal(safePath('/sync?connector=mintsoft#a b'), '/sync?connector=mintsoft')
  for (const bad of ['#cart-checkouts', '//evil.example#x', '/a b#x', '/<x>#y']) assert.equal(safePath(bad), null, bad)
})

test('a hand-made order is never named by its free-text external number', () => {
  const order = { id: 'abcdefgh1234', orderNumber: null, externalOrderNumber: 'Mrs Smith, phone order' }
  assert.equal(orderLabel(order, false), 'abcdefgh')
  assert.equal(orderLabel(order, true), 'Mrs Smith, phone order')
})

test('types a role may not see are refused', () => {
  assert.equal(mayReceivePushType('WAREHOUSE', 'NEW_ORDER'), true)
  assert.equal(mayReceivePushType('SUPPLIER', 'NEW_ORDER'), false)
  assert.equal(mayReceivePushType('ADMIN', 'NOPE'), false)
})

test('the sending key: raw or base64; anything else is "invalid" without quoting it', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const json = JSON.stringify({ project_id: 'throwaway-project', client_email: 'a@b.example.test', private_key: privateKey })
  for (const value of [json, Buffer.from(json).toString('base64')]) assert.equal(readServiceAccount({ FCM_SERVICE_ACCOUNT_JSON: value }).state, 'ok')
  assert.deepEqual(readServiceAccount({}), { state: 'missing' })
  for (const value of ['{"private_key":"SECRET"', 'SECRET', JSON.stringify({ project_id: '../x', client_email: 'a@b', private_key: privateKey }), json.replace('PRIVATE', 'BROKEN')]) {
    assert.deepEqual(readServiceAccount({ FCM_SERVICE_ACCOUNT_JSON: value }), { state: 'invalid' })
  }
})

test('the outbound-write hold does not govern the two Google hosts (and is unchanged for the others)', () => {
  for (const url of ['https://oauth2.googleapis.com/token', 'https://fcm.googleapis.com/v1/projects/x/messages:send']) {
    assert.equal(outboundWriteRefusal({ connectorName: 'Firebase Cloud Messaging', method: 'POST', url: new URL(url), env: {} }), null)
  }
  assert.notEqual(outboundWriteRefusal({ connectorName: 'Firebase Cloud Messaging', method: 'POST', url: new URL('https://api.xero.com/api.xro/2.0/Invoices'), env: {} }), null)
})
