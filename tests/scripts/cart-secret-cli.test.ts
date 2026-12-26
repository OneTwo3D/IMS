import assert from 'node:assert/strict'
import test from 'node:test'

import { runCartSecretCli } from '../../scripts/cart-secret-cli'
import { getSettingValues } from '../../lib/settings-store'

/** `npm run cart:secret:set`: one of the cart engine's three secrets from standard input, stored encrypted, never printed. Only a stand-in database is used. */

process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

const SECRET = 'sk-test-Value-That-Must-Not-Show-123'
const ARGS = ['--key', 'dutify_api_key', '--by', 'jan', '--reason', 'first key']

function setup(input: string = `${SECRET}\n`, opts: { isTty?: boolean; failAudit?: boolean } = {}) {
  const settings = new Map<string, string>()
  const audits: Record<string, unknown>[] = []
  const make = (s: Map<string, string>, a: typeof audits) => ({
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => (s.has(where.key) ? { key: where.key, value: s.get(where.key)! } : null),
      findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.flatMap((key) => (s.has(key) ? [{ key, value: s.get(key)! }] : [])),
      upsert: async ({ where, create }: { where: { key: string }; create: { value: string } }) => { s.set(where.key, create.value) },
    },
    activityLog: { create: async ({ data }: { data: Record<string, unknown> }) => { if (opts.failAudit) throw new Error(`audit down ${SECRET}`); a.push(data) } },
  })
  const db = {
    $transaction: async <T,>(fn: (tx: ReturnType<typeof make>) => Promise<T>) => {
      const s = new Map(settings); const a = [...audits]
      const result = await fn(make(s, a))
      settings.clear(); for (const [k, v] of s) settings.set(k, v)
      audits.length = 0; audits.push(...a)
      return result
    },
  }
  const out: string[] = []
  let reads = 0
  const run = (argv: string[] = ARGS) => runCartSecretCli({
    argv, db: db as never, isTty: opts.isTty ?? false, readInput: async () => { reads += 1; return input },
    stdout: { log: (m: string) => out.push(m) }, stderr: { error: (m: string) => out.push(m) }, disconnect: async () => {},
  })
  return { run, settings, audits, out, reads: () => reads, client: make(settings, audits) }
}

test('stores each key encrypted, with an audit entry that names who, why and the key only', async () => {
  for (const key of ['dutify_api_key', 'calcurates_website_key', 'cart_dummy_payment_secret']) {
    const s = setup()
    assert.equal(await s.run(['--key', key, '--by', 'jan', '--reason', 'first key']), 0, s.out.join('\n'))
    const stored = s.settings.get(key)!
    assert.ok(stored && !stored.includes(SECRET))
    assert.equal((await getSettingValues([key], s.client as never)).get(key), SECRET, 'the reader decrypts it')
    assert.equal(s.audits.length, 1)
    assert.equal(s.audits[0]!.entityId, key)
    assert.deepEqual(s.audits[0]!.metadata, { by: 'jan', reason: 'first key', key })
    const said = JSON.stringify([s.out, s.audits])
    assert.ok(!said.includes(SECRET) && !said.includes(stored) && !said.includes(String(SECRET.length)), said)
  }
})

test('an empty value or one with a space inside is refused and nothing is written', async () => {
  for (const input of ['', '\n', '   \n', 'two words', 'a\tb', 'first\nsecond', 'x'.repeat(2001), 'key\u0007bell', 'key\u201dquote', 'key\u00e9', 'key\u007f']) {
    const s = setup(input)
    assert.equal(await s.run(), 3, JSON.stringify(input.slice(0, 20)))
    assert.deepEqual([s.settings.size, s.audits.length], [0, 0])
    assert.ok(!s.out.join('\n').includes('second'))
  }
})

test('only the three keys, and the value only from a pipe: never an argument, and no argument is repeated', async () => {
  const cases = [
    ['--key', 'email_smtp_pass', '--by', 'jan', '--reason', 'r'], ['--key', SECRET, '--by', 'jan', '--reason', 'r'], [...ARGS, '--value', SECRET], [...ARGS, SECRET],
    ['--key', 'dutify_api_key', '--reason', 'r'], ['--key', 'dutify_api_key', '--by', 'jan'], ['--key', 'dutify_api_key', '--by', 'a@b.example', '--reason', 'r'],
  ]
  for (const argv of cases) {
    const s = setup()
    assert.equal(await s.run(argv), 3, argv.join(' '))
    assert.deepEqual([s.reads(), s.settings.size], [0, 0])
    assert.ok(!s.out.join('\n').includes(SECRET))
  }
  const typed = setup(undefined, { isTty: true })
  assert.equal(await typed.run(), 3)
  assert.equal(typed.reads(), 0)
})

test('a failed audit write stores nothing and says nothing of the value', async () => {
  const s = setup(undefined, { failAudit: true })
  assert.equal(await s.run(), 5)
  assert.equal(s.settings.size, 0)
  assert.ok(!s.out.join('\n').includes(SECRET))
})
