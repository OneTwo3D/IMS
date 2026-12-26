import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { mock } from 'node:test'
import { format } from 'node:util'

import { liveBusinessIdValidator } from '../../../lib/domain/cart/providers/business-ids'
import { resetShopStateForTests, shopState } from '../../../lib/domain/cart/providers/shop-state'
import type { BusinessIdFact } from '../../../lib/domain/cart/quote/types'
import type { connectorFetch } from '../../../lib/security/connector-fetch'

/** Which business identifier counts, what is asked of VIES and EOS for it, and how long an answer is remembered. No test opens a connection. */

const logged: string[] = []
for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) mock.method(console, name, (...args: unknown[]) => void logged.push(format(...args)))
test.beforeEach(() => {
  logged.length = 0
  resetShopStateForTests()
})

type Answer = 'valid' | 'invalid' | 'unreachable'

/** The two services, answering what they are set to; `calls` holds each number sent, with the service. */
function world(answers: { eos?: Answer; vies?: Answer } = {}) {
  const calls: string[] = []
  const clock = { at: 1_000_000 }
  const set = { eos: answers.eos ?? 'valid', vies: answers.vies ?? 'valid' } as { eos: Answer; vies: Answer }
  const fetchImpl: typeof connectorFetch = async (url, init) => {
    const body = String(init?.body)
    const eos = String(url).includes('/eos/')
    const answer = eos ? set.eos : set.vies
    calls.push(eos ? `eos ${/<ev:eori>([^<]*)</.exec(body)![1]}` : `vies ${Object.values(JSON.parse(body) as Record<string, string>).join(' ')}`)
    if (answer === 'unreachable') return new Response('down', { status: 503 })
    if (!eos) return new Response(JSON.stringify({ valid: answer === 'valid' }), { status: 200 })
    return new Response(`<Envelope><Body><validateEORIResponse><return><result><status>${answer === 'valid' ? 0 : 1}</status></result></return></validateEORIResponse></Body></Envelope>`, { status: 200 })
  }
  const validator = liveBusinessIdValidator({ fetchImpl, now: () => clock.at })
  const check = (eori: string | null, vatNumber: string | null, country = 'DE') => validator.check({ eori, vatNumber, country })
  return { calls, clock, set, check }
}

const EORI = 'DE000000000000001'
const VAT = 'FR00000000002'
const byEori: BusinessIdFact = { state: 'valid', identifier: { kind: 'eori', value: EORI } }
const byVat: BusinessIdFact = { state: 'valid', identifier: { kind: 'vat_number', value: VAT } }
const unchecked: BusinessIdFact = { state: 'unverified', identifier: { kind: 'eori', value: EORI } }
const INVALID: BusinessIdFact = { state: 'invalid' }
const UNAVAILABLE: BusinessIdFact = { state: 'unavailable' }

// The EORI, the VAT number, the outcome, then whether EOS is asked and whether VIES is asked.
type Case = 'absent' | 'bad' | Answer
const TABLE: [Case, Case, BusinessIdFact, boolean, boolean][] = [
  ['absent', 'absent', INVALID, false, false],
  ['absent', 'bad', INVALID, false, false],
  ['absent', 'invalid', INVALID, false, true],
  ['absent', 'valid', byVat, false, true],
  ['absent', 'unreachable', UNAVAILABLE, false, true],
  ['bad', 'absent', INVALID, false, false],
  ['bad', 'bad', INVALID, false, false],
  ['bad', 'invalid', INVALID, false, true],
  ['bad', 'valid', byVat, false, true],
  ['bad', 'unreachable', UNAVAILABLE, false, true],
  ['invalid', 'absent', INVALID, true, false],
  ['invalid', 'bad', INVALID, true, false],
  ['invalid', 'invalid', INVALID, true, true],
  ['invalid', 'valid', byVat, true, true],
  ['invalid', 'unreachable', UNAVAILABLE, true, true],
  ['valid', 'absent', byEori, true, false],
  ['valid', 'bad', byEori, true, false],
  ['valid', 'invalid', byEori, true, false],
  ['valid', 'valid', byEori, true, false],
  ['valid', 'unreachable', byEori, true, false],
  ['unreachable', 'absent', unchecked, true, false],
  ['unreachable', 'bad', unchecked, true, false],
  ['unreachable', 'invalid', unchecked, true, true],
  ['unreachable', 'valid', byVat, true, true],
  ['unreachable', 'unreachable', unchecked, true, true],
]

test('the validator checks the EORI first, then the VAT number: all 25 outcomes, with the calls made', async (t) => {
  const kinds: Case[] = ['absent', 'bad', 'invalid', 'valid', 'unreachable']
  assert.deepEqual(TABLE.map(([eori, vat]) => `${eori} ${vat}`), kinds.flatMap((eori) => kinds.map((vat) => `${eori} ${vat}`)))
  for (const [eori, vat, expected, asksEos, asksVies] of TABLE) {
    await t.test(`EORI ${eori}, VAT number ${vat}`, async () => {
      resetShopStateForTests()
      const answer = (value: Case): Answer => (value === 'absent' || value === 'bad' ? 'valid' : value)
      const w = world({ eos: answer(eori), vies: answer(vat) })
      const given = (value: Case, number: string) => (value === 'absent' ? null : value === 'bad' ? 'not-a-number!' : number)
      assert.deepEqual(await w.check(given(eori, EORI), given(vat, VAT)), expected)
      assert.deepEqual(w.calls, [...(asksEos ? [`eos ${EORI}`] : []), ...(asksVies ? ['vies FR 00000000002'] : [])])
    })
  }
})

test('unavailable is never valid: VIES down and no EORI', async () => {
  const w = world({ vies: 'unreachable' })
  assert.deepEqual(await w.check(null, VAT), UNAVAILABLE)
  assert.deepEqual(await w.check('   ', VAT), UNAVAILABLE)
})

test('spaces, dots and dashes are removed and letters raised before a number is judged or sent', async () => {
  const w = world({ eos: 'invalid' })
  assert.deepEqual(await w.check(' de-000 000.000\u00a0000001 ', 'fr 00.000-000\u2013002'), byVat)
  assert.deepEqual(w.calls, [`eos ${EORI}`, 'vies FR 00000000002'])
})

test('Greece is EL in a VAT number and GR in an EORI, whichever it was given as', async () => {
  for (const given of ['GR000000003', 'EL000000003']) {
    resetShopStateForTests()
    const w = world()
    assert.deepEqual(await w.check(null, given, 'GR'), { state: 'valid', identifier: { kind: 'vat_number', value: 'EL000000003' } })
    assert.deepEqual(w.calls, ['vies EL 000000003'])
  }
  for (const given of ['GR000000003', 'EL000000003']) {
    const w = world()
    resetShopStateForTests()
    assert.deepEqual(await w.check(given, null, 'GR'), { state: 'valid', identifier: { kind: 'eori', value: 'GR000000003' } })
    assert.deepEqual(w.calls, ['eos GR000000003'])
  }
  resetShopStateForTests()
  const both = world()
  await both.check('el 000000003', null, 'GR')
  await both.check('GR000000003', null, 'GR')
  assert.deepEqual(both.calls, ['eos GR000000003'], 'one number, remembered once')
  resetShopStateForTests()
  const down = world({ eos: 'unreachable' })
  assert.deepEqual(await down.check('EL000000003', null, 'GR'), { state: 'unverified', identifier: { kind: 'eori', value: 'GR000000003' } })
})

test('slow numbers of one member state do not switch VIES off for a number of another', async () => {
  const calls: string[] = []
  const validator = liveBusinessIdValidator({
    timeoutMs: 20,
    fetchImpl: (_url, init) => {
      const { countryCode, vatNumber } = JSON.parse(String(init?.body)) as { countryCode: string; vatNumber: string }
      calls.push(countryCode + vatNumber)
      return countryCode === 'DE' ? new Promise<Response>(() => {}) : Promise.resolve(new Response(JSON.stringify({ valid: true }), { status: 200 }))
    },
  })
  const check = (vatNumber: string) => validator.check({ eori: null, vatNumber, country: 'DE' })
  for (const n of [1, 2, 3]) assert.deepEqual(await check(`DE00000000${n}`), UNAVAILABLE)
  assert.deepEqual(await check('NL000000000B01'), { state: 'valid', identifier: { kind: 'vat_number', value: 'NL000000000B01' } })
  assert.equal(calls.length, 4)
  // The slow number itself is remembered for its 30 seconds.
  await check('DE000000001')
  assert.equal(calls.length, 4)
})

test('a number with a bad format is invalid without a call', async () => {
  const w = world()
  // Not of the EU-27 (GB and XI never count for an EU destination), too short, too long, other characters.
  for (const eori of ['GB000000000000', 'XI000000000000', 'CH0000000', 'MC0000000', 'NO0000000', 'DE', '000000000', `DE${'0'.repeat(16)}`, 'DE00/00', 'DE00+0', 'DÉ0000']) {
    assert.deepEqual(await w.check(eori, null), INVALID, eori)
  }
  for (const vat of ['GB000000000', 'XI000000000', 'CHE000000000', 'DE', 'DE0', `DE${'0'.repeat(13)}`, '000000000', 'DE00_00', 'DE00<00']) {
    assert.deepEqual(await w.check(null, vat), INVALID, vat)
  }
  assert.deepEqual(w.calls, [])
})

test('the number need not be of the destination\'s country, and VIES\'s general pattern is taken', async () => {
  const w = world()
  assert.equal((await w.check(null, 'IE0A+0000*', 'DE')).state, 'valid')
  assert.deepEqual(w.calls, ['vies IE 0A+0000*'])
})

test('results are remembered for 24 hours when valid, 1 hour when invalid, 30 seconds when unreachable', async () => {
  for (const [answer, lifetime] of [['valid', 24 * 3_600_000], ['invalid', 3_600_000], ['unreachable', 30_000]] as const) {
    for (const which of ['eos', 'vies'] as const) {
      resetShopStateForTests()
      const w = world({ [which]: answer })
      const ask = () => (which === 'eos' ? w.check(EORI, null) : w.check(null, VAT))
      const first = await ask()
      w.clock.at += lifetime - 1
      assert.deepEqual(await ask(), first)
      assert.equal(w.calls.length, 1, `${which} ${answer}: still remembered`)
      w.clock.at += 1
      await ask()
      assert.equal(w.calls.length, 2, `${which} ${answer}: asked again`)
    }
  }
})

test('nothing is refreshed ahead of its time, and a service that is back is asked after 30 seconds', async () => {
  const w = world({ vies: 'unreachable' })
  assert.deepEqual(await w.check(null, VAT), UNAVAILABLE)
  w.set.vies = 'valid'
  w.clock.at += 29_999
  assert.deepEqual(await w.check(null, VAT), UNAVAILABLE)
  w.clock.at += 1
  assert.deepEqual(await w.check(null, VAT), byVat)
  w.clock.at += 23 * 3_600_000
  await w.check(null, VAT)
  await new Promise((done) => setImmediate(done))
  assert.equal(w.calls.length, 2)
})

test('those who ask for one number at once share one call', async () => {
  const w = world()
  const all = await Promise.all([w.check(null, VAT), w.check(null, VAT), w.check(null, 'fr 00000000002')])
  assert.deepEqual(all, [byVat, byVat, byVat])
  assert.equal(w.calls.length, 1)
})

test('at most 1000 numbers are remembered, the oldest going first', async () => {
  const w = world()
  const number = (n: number) => `FR${String(n).padStart(11, '0')}`
  for (let n = 0; n <= 1000; n++) await w.check(null, number(n))
  assert.equal(w.calls.length, 1001)
  await w.check(null, number(1000))
  await w.check(null, number(1))
  assert.equal(w.calls.length, 1001)
  await w.check(null, number(0))
  assert.equal(w.calls.length, 1002)
})

test('one service being down does not pause the other; a member state being down pauses neither', async () => {
  const numbers = [1, 2, 3, 4].map((n) => `FR0000000000${n}`)
  const w = world({ vies: 'unreachable' })
  for (const vat of numbers.slice(0, 3)) await w.check(null, vat)
  assert.equal(w.calls.length, 3)
  assert.deepEqual(await w.check(null, numbers[3]!), UNAVAILABLE)
  assert.equal(w.calls.length, 3, 'VIES is left alone after 3 failures')
  assert.equal(logged.filter((line) => line.includes('provider_paused')).length, 0, 'a number not asked is not logged')
  assert.deepEqual(await w.check(EORI, null), byEori)
  assert.equal(w.calls.length, 4, 'EOS is still asked')
  w.clock.at += 60_000
  w.set.vies = 'valid'
  assert.equal((await w.check(null, numbers[3]!)).state, 'valid')

  resetShopStateForTests()
  const eosDown = world({ eos: 'unreachable' })
  for (const n of [1, 2, 3, 4]) await eosDown.check(`DE00000000000000${n}`, VAT)
  assert.equal(eosDown.calls.filter((call) => call.startsWith('eos')).length, 3)
  assert.equal(eosDown.calls.filter((call) => call.startsWith('vies')).length, 1)

  resetShopStateForTests()
  const calls: string[] = []
  const validator = liveBusinessIdValidator({
    fetchImpl: async (_url, init) => {
      calls.push(String(init?.body))
      return new Response(JSON.stringify({ actionSucceed: false, errorWrappers: [{ error: 'MS_UNAVAILABLE' }] }), { status: 200 })
    },
  })
  for (const vatNumber of numbers) assert.deepEqual(await validator.check({ eori: null, vatNumber, country: 'FR' }), UNAVAILABLE)
  assert.equal(calls.length, 4)
})

test('the number appears in no log line, and the memory holds only its hash', async () => {
  const w = world({ eos: 'unreachable', vies: 'unreachable' })
  for (const n of [1, 2, 3, 4]) await w.check(`DE00000000000000${n}`, `FR0000000000${n}`)
  assert.ok(logged.length > 0)
  for (const line of logged) assert.match(line, /^\[cart\] (eos|vies) (unavailable|provider paused): [a-z0-9_]+$/)
  const state = shopState()
  const held = JSON.stringify([state.businessIds, state.eos, state.vies], (_, value) => (value instanceof Map ? [...value] : value))
  assert.ok(held.includes(createHash('sha256').update('DE000000000000001').digest('hex')))
  assert.doesNotMatch(held, /0000000000[1-4]/)
})
