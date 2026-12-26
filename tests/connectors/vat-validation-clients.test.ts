import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { format } from 'node:util'

import { checkEosEori } from '../../lib/connectors/vat-validation/eos-client'
import { checkViesVatNumber } from '../../lib/connectors/vat-validation/vies-client'
import { resolveOutboundConnector } from '../../lib/security/outbound-write-grant'
import type { connectorFetch } from '../../lib/security/connector-fetch'

/**
 * The clients of VIES and of the EU's EORI check. NOTHING HERE WAS RECORDED FROM THE SERVICES: every answer is written from their published
 * interface documents (the VIES swagger file and the fault list of the VIES WSDL; the EOS validation WSDL). No number is a real one, and no test
 * opens a connection.
 */

const logged: string[] = []
for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) mock.method(console, name, (...args: unknown[]) => void logged.push(format(...args)))

type Sent = { url: string; init: RequestInit; options: Parameters<typeof connectorFetch>[2] }
function service(status: number, body: string) {
  const sent: Sent[] = []
  const fetchImpl: typeof connectorFetch = async (url, init, options) => {
    sent.push({ url: String(url), init: init ?? {}, options })
    return new Response(body, { status })
  }
  return { sent, fetchImpl }
}
const failing = (error: Error): typeof connectorFetch => async () => { throw error }
const hangs: typeof connectorFetch = () => new Promise<Response>(() => {})

const json = (value: object) => JSON.stringify(value)
const viesAnswer = (valid: boolean) => json({ countryCode: 'DE', vatNumber: '000000000', requestDate: '2026-01-01T00:00:00.000Z', valid, requestIdentifier: '', name: 'A Trader Ltd', address: '1 Hidden Lane' })
const viesFault = (error: string) => json({ actionSucceed: false, errorWrappers: [{ error, message: 'text of the service' }] })
const vies = (fetchImpl: typeof connectorFetch, timeoutMs?: number) => checkViesVatNumber({ countryCode: 'DE', vatNumber: '000000000' }, { fetchImpl, timeoutMs })

test('VIES: the request is the documented one, to the one host, with no redirect and a small answer', async () => {
  const { sent, fetchImpl } = service(200, viesAnswer(true))
  assert.deepEqual(await vies(fetchImpl), { state: 'valid' })
  const [{ url, init, options }] = sent as [Sent]
  assert.equal(url, 'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number')
  assert.equal(init.method, 'POST')
  assert.deepEqual(JSON.parse(String(init.body)), { countryCode: 'DE', vatNumber: '000000000' })
  assert.equal(options.connectorName, 'VIES')
  assert.equal(options.refuseRedirects, true)
  assert.equal(options.env?.CONNECTOR_FETCH_MAX_RESPONSE_BYTES, '65536')
  assert.ok(init.signal instanceof AbortSignal)
  // A read: the outbound-write hold governs only WooCommerce, Mintsoft and Xero.
  assert.equal(resolveOutboundConnector(options.connectorName, new URL(url)), null)
})

test('VIES: a valid answer is valid, an invalid one invalid, and only its own explicit no is a no', async () => {
  assert.deepEqual(await vies(service(200, viesAnswer(true)).fetchImpl), { state: 'valid' })
  assert.deepEqual(await vies(service(200, viesAnswer(false)).fetchImpl), { state: 'invalid' })
  for (const status of [200, 400]) assert.deepEqual(await vies(service(status, viesFault('INVALID_INPUT')).fetchImpl), { state: 'invalid' }, String(status))
})

test('VIES: a fault of the service or of a member state is unavailable, with a code of its own', async () => {
  const faults: [string, string][] = [
    ['MS_UNAVAILABLE', 'vies_ms_unavailable'], ['MS_MAX_CONCURRENT_REQ', 'vies_ms_busy'], ['TIMEOUT', 'vies_ms_timeout'],
    ['SERVICE_UNAVAILABLE', 'vies_service_unavailable'], ['GLOBAL_MAX_CONCURRENT_REQ', 'vies_global_busy'], ['SOMETHING_NEW', 'vies_fault'],
    ['IP_BLOCKED', 'vies_ip_blocked'], ['GLOBAL_MAX_CONCURRENT_REQ_TIME', 'vies_global_busy'], ['MS_MAX_CONCURRENT_REQ_TIME', 'vies_ms_busy'], ['VAT_BLOCKED', 'vies_fault'],
  ]
  for (const [error, code] of faults) {
    for (const status of [200, 500]) assert.deepEqual(await vies(service(status, viesFault(error)).fetchImpl), { state: 'unavailable', code }, `${status} ${error}`)
  }
  // The answer as VIES's own web page reads it: a fault can also come in `userError` beside `valid`.
  assert.deepEqual(await vies(service(200, json({ valid: false, userError: 'MS_UNAVAILABLE' })).fetchImpl), { state: 'unavailable', code: 'vies_ms_unavailable' })
  assert.deepEqual(await vies(service(200, json({ valid: false, userError: 'INVALID' })).fetchImpl), { state: 'invalid' })
  assert.deepEqual(await vies(service(200, json({ valid: true, userError: 'VALID' })).fetchImpl), { state: 'valid' })
  assert.deepEqual(await vies(service(200, json({ actionSucceed: false })).fetchImpl), { state: 'unavailable', code: 'vies_fault' })
})

test('VIES: a timeout, a 5xx, a redirect, no connection and an unreadable reply are unavailable', async () => {
  // A code of its own: VIES waits on the member state, so a slow one is not VIES being down.
  assert.deepEqual(await vies(hangs, 20), { state: 'unavailable', code: 'vies_timeout' })
  assert.deepEqual(await vies(failing(new Error('VIES answered with a redirect')), 20), { state: 'unavailable', code: 'unreachable' })
  assert.deepEqual(await vies(service(503, '<html>down</html>').fetchImpl), { state: 'unavailable', code: 'http_503' })
  assert.deepEqual(await vies(service(429, '').fetchImpl), { state: 'unavailable', code: 'http_429' })
  assert.deepEqual(await vies(service(500, viesAnswer(false)).fetchImpl), { state: 'unavailable', code: 'http_500' })
  for (const body of ['', '<html>maintenance</html>', 'null', '[]', '{}', json({ valid: 'false' })]) {
    assert.deepEqual(await vies(service(200, body).fetchImpl), { state: 'unavailable', code: 'unreadable' }, body)
  }
})

test('VIES: a reply about another country is unreadable; the number in it is not compared', async () => {
  const reply = (over: object) => vies(service(200, json({ valid: true, ...over })).fetchImpl)
  for (const over of [{ countryCode: 'FR', vatNumber: '000000000' }, { countryCode: 'FR' }]) {
    assert.deepEqual(await reply(over), { state: 'unavailable', code: 'unreadable' }, json(over))
    assert.deepEqual(await reply({ ...over, valid: false }), { state: 'unavailable', code: 'unreadable' }, json(over))
  }
  // VIES may correct a number before it checks it (a zero added, the prefix taken or left).
  for (const over of [{}, { countryCode: '' }, { countryCode: null }, { countryCode: 'de' }, { countryCode: 'DE', vatNumber: '0000000000' },
    { vatNumber: 'DE000000000' }, { countryCode: 'DE', vatNumber: 0 }, { vatNumber: '999999999' }]) {
    assert.deepEqual(await reply(over), { state: 'valid' }, json(over))
  }
  const greek = (countryCode: string) => checkViesVatNumber({ countryCode: 'EL', vatNumber: '000000000' }, { fetchImpl: service(200, json({ valid: true, countryCode })).fetchImpl })
  for (const countryCode of ['EL', 'GR']) assert.deepEqual(await greek(countryCode), { state: 'valid' }, countryCode)
})

test('VIES: valid beside a userError that says otherwise is never valid', async () => {
  const reply = (over: object, valid = true) => vies(service(200, json({ valid, ...over })).fetchImpl)
  for (const over of [{ userError: 'INVALID' }, { userError: 'INVALID_INPUT' }, { userError: 7 }, { errorWrappers: [{ error: 'INVALID_INPUT' }] }]) {
    assert.deepEqual(await reply(over), { state: 'unavailable', code: 'unreadable' }, json(over))
  }
  // A fault of the service keeps its own code, so that it counts towards the pause.
  for (const [userError, code] of [['SERVICE_UNAVAILABLE', 'vies_service_unavailable'], ['IP_BLOCKED', 'vies_ip_blocked'], ['MS_UNAVAILABLE', 'vies_ms_unavailable'], ['SOMETHING_NEW', 'vies_fault']]) {
    assert.deepEqual(await reply({ userError }), { state: 'unavailable', code }, userError)
  }
  for (const userError of ['VALID', '', undefined]) assert.deepEqual(await reply({ userError }), { state: 'valid' }, String(userError))
  assert.deepEqual(await reply({ userError: '' }, false), { state: 'invalid' })
})

const soap = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?><S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>${inner}</S:Body></S:Envelope>`
const result = (status: string) => `<result><eori>DE000000000000000</eori><status>${status}</status><statusDescr>x</statusDescr><name>A Trader Ltd</name><address>1 Hidden Lane</address></result>`
const eosAnswer = (results: string) => soap(`<ns0:validateEORIResponse xmlns:ns0="http://eori.ws.eos.dds.s/"><return><requestDate>01/01/2026</requestDate>${results}</return></ns0:validateEORIResponse>`)
const eos = (fetchImpl: typeof connectorFetch, number = 'DE000000000000000', timeoutMs?: number) => checkEosEori(number, { fetchImpl, timeoutMs })

test('EOS: the request is the documented one, with what is put into it escaped', async () => {
  const { sent, fetchImpl } = service(200, eosAnswer(result('0')))
  await eos(fetchImpl, 'DE<&>"\'')
  const [{ url, init, options }] = sent as [Sent]
  assert.equal(url, 'https://ec.europa.eu/taxation_customs/dds2/eos/validation/services/validation')
  assert.equal(init.method, 'POST')
  assert.match(String(init.body), /xmlns:ev="http:\/\/eori\.ws\.eos\.dds\.s\/"/)
  assert.match(String(init.body), /<ev:validateEORI><ev:eori>DE&lt;&amp;&gt;&quot;&apos;<\/ev:eori><\/ev:validateEORI>/)
  assert.equal(new Headers(init.headers).get('content-type'), 'text/xml; charset=utf-8')
  assert.equal(options.connectorName, 'EOS')
  assert.equal(options.refuseRedirects, true)
  assert.equal(options.env?.CONNECTOR_FETCH_MAX_RESPONSE_BYTES, '65536')
})

test('EOS: status 0 is valid, 1 is invalid', async () => {
  assert.deepEqual(await eos(service(200, eosAnswer(result('0'))).fetchImpl), { state: 'valid' })
  assert.deepEqual(await eos(service(200, eosAnswer(result('1'))).fetchImpl), { state: 'invalid' })
})

test('EOS: a reply about another number is unreadable; one that names none is judged as before', async () => {
  const named = (eori: string) => service(200, eosAnswer(`<result>${eori}<status>0</status></result>`)).fetchImpl
  assert.deepEqual(await eos(named('<eori>DE000000000000001</eori>')), { state: 'unavailable', code: 'unreadable' })
  for (const eori of ['', '<eori/>', '<eori> de 000000000000000 </eori>']) assert.deepEqual(await eos(named(eori)), { state: 'valid' }, eori)
  // Greece is GR in an EORI; a reply that says EL means the same number.
  assert.deepEqual(await eos(named('<eori>EL000000003</eori>'), 'GR000000003'), { state: 'valid' })
})

test('EOS: a fault, a timeout, a 5xx and an unreadable reply are unavailable', async () => {
  const fault = soap('<S:Fault><faultcode>S:Server</faultcode><faultstring>text of the service</faultstring></S:Fault>')
  for (const status of [200, 500]) assert.deepEqual(await eos(service(status, fault).fetchImpl), { state: 'unavailable', code: 'eos_fault' }, String(status))
  assert.deepEqual(await eos(hangs, 'DE000000000000000', 20), { state: 'unavailable', code: 'timeout' })
  assert.deepEqual(await eos(failing(new Error('boom'))), { state: 'unavailable', code: 'unreachable' })
  assert.deepEqual(await eos(service(503, 'down').fetchImpl), { state: 'unavailable', code: 'http_503' })
  assert.deepEqual(await eos(service(500, eosAnswer(result('1'))).fetchImpl), { state: 'unavailable', code: 'http_500' })
  const unreadable = [
    '', '<html>maintenance</html>', 'not xml <', eosAnswer(''), eosAnswer(result('0') + result('0')), eosAnswer(result('2')), eosAnswer(result('')),
    eosAnswer('<errorDescription>too many</errorDescription>'), '<!DOCTYPE x [<!ENTITY a "b">]><x/>', soap('<other><status>1</status></other>'),
  ]
  for (const body of unreadable) assert.deepEqual(await eos(service(200, body).fetchImpl), { state: 'unavailable', code: 'unreadable' }, body.slice(-120))
})

test('the limit of a call covers the body too', async () => {
  const slowBody: typeof connectorFetch = async () => new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) }), { status: 200 })
  assert.deepEqual(await vies(slowBody, 20), { state: 'unavailable', code: 'vies_timeout' })
  assert.deepEqual(await eos(slowBody, 'DE000000000000000', 20), { state: 'unavailable', code: 'timeout' })
})

test('the clients log nothing', () => {
  // Node's own warnings aside, which come through the console too.
  assert.deepEqual(logged.filter((line) => !line.includes('DeprecationWarning')), [])
})
