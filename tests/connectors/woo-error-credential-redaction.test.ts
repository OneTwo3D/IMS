import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A store can quote the request back in its error text. The WooCommerce client knows which key and secret it sent, so it removes exactly
 * those, and their Basic-auth form, whatever their shape.
 */

// Deliberately not the ck_/cs_ shape the shared scrubber knows.
const KEY = 'example-consumer-key'
const SECRET = 'example-consumer-secret?>'
const BASIC = Buffer.from(`${KEY}:${SECRET}`).toString('base64')
const CREDS = { url: 'https://shop.example.com', key: KEY, secret: SECRET }

let respond: () => Response = () => new Response('', { status: 500 })

mock.module('@/lib/security/connector-fetch', { namedExports: { connectorFetch: async () => respond() } })
mock.module('@/lib/connectors/woocommerce/producer-egress', { namedExports: { wooEgressHold: () => ({ held: false }) } })

const ECHO = `key=[${KEY}] secret=[${SECRET}] sent ${BASIC} escaped ${BASIC.replaceAll('/', '\\/')} end`
const BODIES: Array<[string, () => Response]> = [
  ['a JSON code and message', () => new Response(JSON.stringify({ code: KEY, message: ECHO }), { status: 401, headers: { 'content-type': 'application/json' } })],
  ['a JSON body with no message', () => new Response(JSON.stringify({ data: { echo: ECHO } }), { status: 401, headers: { 'content-type': 'application/json' } })],
  ['a text body', () => new Response(ECHO, { status: 500, headers: { 'content-type': 'text/html' } })],
  ['a body the excerpt cuts through', () => new Response(`${'x '.repeat(240)}${KEY} ${SECRET} ${BASIC}`, { status: 500 })],
]

for (const [label, body] of BODIES) {
  test(`wcFetch, wcPost and wcPut remove the credentials from ${label}`, async () => {
    const { wcFetch, wcPost, wcPut } = await import('@/lib/connectors/woocommerce/api')
    for (const call of [() => wcFetch('/x', {}, CREDS), () => wcPost('/x', {}, CREDS), () => wcPut('/x', {}, CREDS)]) {
      respond = body
      const { error } = await call()
      assert.ok(error, 'the call reports the failure')
      for (const leaked of ['example-consumer', 'consumer-key', 'consumer-secret', BASIC.slice(0, 12)]) {
        assert.ok(!error.includes(leaked), `${leaked} in: ${error}`)
      }
    }
  })
}
