import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { runShopApiCredentialCli } from '../../scripts/shop-api-credential'

/** `npm run shop-api:credential`: create, revoke and list the shop's service credentials. Only a stand-in database is used. */

type Row = { id: string; name: string; tokenHash: string; revokedAt: Date | null; lastSeenAt: Date | null; createdAt: Date }

function setup(opts: { fail?: Error; logFail?: Error } = {}) {
  const rows: Row[] = []
  const log: Record<string, unknown>[] = []
  const db = {
    // All or nothing, as a transaction is.
    $transaction: async <T,>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const before = [rows.map((row) => ({ ...row })), log.length] as const
      try {
        return await work(db)
      } catch (error) {
        rows.splice(0, rows.length, ...before[0])
        log.length = before[1]
        throw error
      }
    },
    activityLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (opts.logFail) throw opts.logFail
        log.push(data)
      },
    },
    shopApiClient: {
      create: async ({ data }: { data: { name: string; tokenHash: string } }) => {
        if (opts.fail) throw opts.fail
        if (rows.some((row) => row.name === data.name)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
        const row = { id: `id-${rows.length + 1}`, revokedAt: null, lastSeenAt: null, createdAt: new Date('2026-12-25T10:00:00Z'), ...data }
        rows.push(row)
        return row
      },
      updateMany: async ({ where, data }: { where: { id: string; revokedAt: null }; data: { revokedAt: Date } }) => {
        const hit = rows.filter((row) => row.id === where.id && row.revokedAt === where.revokedAt)
        for (const row of hit) row.revokedAt = data.revokedAt
        return { count: hit.length }
      },
      findUnique: async ({ where }: { where: { id: string } }) => rows.find((row) => row.id === where.id) ?? null,
      // Returns whole rows, hash included, as a careless query would: what is printed must not depend on the selection.
      findMany: async () => rows,
    },
  }
  const run = async (argv: string[], now = new Date('2026-12-25T11:00:00Z')) => {
    const out: string[] = []
    const err: string[] = []
    const code = await runShopApiCredentialCli({
      argv, db: db as never, now, disconnect: async () => {},
      stdout: { log: (m: string) => out.push(m) }, stderr: { error: (m: string) => err.push(m) },
    })
    return { code, out, err, all: [...out, ...err].join('\n') }
  }
  return { rows, log, run }
}

const WHO = ['--by', 'Operator', '--reason', 'new web server']
const create = (name: string) => ['create', '--name', name, ...WHO]
const revoke = (id: string) => ['revoke', '--id', id, ...WHO]

test('create prints the token once, alone on standard output, and stores only its hash', async () => {
  const { rows, run } = setup()
  const result = await run(create('  Webshop  '))
  assert.equal(result.code, 0, result.all)
  assert.equal(result.out.length, 1)
  const token = result.out[0]!
  assert.match(token, /^o3dshop_[0-9a-f]{64}$/)
  assert.equal(result.all.split(token).length, 2, 'once')
  assert.equal(rows[0]!.name, 'Webshop')
  assert.equal(rows[0]!.tokenHash, createHash('sha256').update(token).digest('hex'))
  assert.ok(!JSON.stringify(rows).includes(token))
  assert.ok(!result.all.includes(rows[0]!.tokenHash))
  const second = await run(create('Other'))
  assert.notEqual(second.out[0], token)
})

test('create refuses a name already in use', async () => {
  const { rows, run } = setup()
  await run(create('Webshop'))
  const result = await run(create('Webshop'))
  assert.equal(result.code, 3)
  assert.match(result.err.join(), /already in use/)
  assert.deepEqual(result.out, [])
  assert.equal(rows.length, 1)
})

test('a name is 1 to 60 printable characters', async () => {
  const { rows, run } = setup()
  // Also invisible or direction-changing characters (Cf) and the line and paragraph separators (Zl, Zp).
  for (const name of ['', '   ', 'x'.repeat(61), 'two\nlines', 'bell\u0007', 'pohs\u202eweb', 'zero\u200bwidth', 'two\u2028lines', 'two\u2029paragraphs']) {
    const result = await run(create(name))
    assert.equal(result.code, 3, JSON.stringify(name))
    assert.deepEqual(result.out, [])
  }
  assert.equal(rows.length, 0)
  assert.equal((await run(create('x'.repeat(60)))).code, 0)
})

test('revoke sets revokedAt, keeps the first date on a second run and says so', async () => {
  const { rows, run } = setup()
  await run(create('Webshop'))
  const first = await run(revoke('id-1'), new Date('2026-12-25T12:00:00Z'))
  assert.equal(first.code, 0, first.all)
  assert.deepEqual(rows[0]!.revokedAt, new Date('2026-12-25T12:00:00Z'))
  const again = await run(revoke('id-1'), new Date('2026-12-26T12:00:00Z'))
  assert.equal(again.code, 0)
  assert.match(again.all, /already revoked.*2026-12-25T12:00:00\.000Z/)
  assert.deepEqual(rows[0]!.revokedAt, new Date('2026-12-25T12:00:00Z'))
})

test('revoke of an unknown id exits non-zero', async () => {
  const { run } = setup()
  const result = await run(revoke('id-9'))
  assert.equal(result.code, 3)
  assert.match(result.err.join(), /No credential has that id/)
})

test('list prints ids, names and dates and no hash', async () => {
  const { rows, run } = setup()
  assert.match((await run(['list'])).all, /No credentials/)
  await run(create('Webshop'))
  await run(create('Old shop'))
  await run(revoke('id-2'), new Date('2026-12-25T12:00:00Z'))
  rows[0]!.lastSeenAt = new Date('2026-12-25T11:30:00Z')
  const result = await run(['list'])
  assert.equal(result.code, 0)
  assert.equal(result.out.length, 2)
  assert.equal(result.out[0], 'id-1  Webshop  created 2026-12-25T10:00:00.000Z  last seen 2026-12-25T11:30:00.000Z  active')
  assert.equal(result.out[1], 'id-2  Old shop  created 2026-12-25T10:00:00.000Z  last seen never  revoked 2026-12-25T12:00:00.000Z')
  for (const row of rows) assert.ok(!result.all.includes(row.tokenHash))
})

test('a wrong argument gets the usage and is never repeated', async () => {
  const pasted = `o3dshop_${'a'.repeat(64)}`
  const { run } = setup()
  for (const argv of [[], [pasted], ['create'], ['create', '--name'], ['create', pasted, 'x'], ['create', '--name', 'a', pasted], ['revoke', '--name', pasted], ['list', pasted], ['delete', '--id', pasted], ['revoke', '--id', pasted], ['create', '--name', 'a', '--by', 'b', '--reason', 'c', pasted], ['create', '--name', 'a', '--name', pasted], ['list', '--by', pasted]]) {
    const result = await run(argv)
    assert.equal(result.code, 3, JSON.stringify(argv))
    assert.ok(!result.all.includes(pasted), result.all)
  }
})

test('a database failure is reported by its class only', async () => {
  const { run } = setup({ fail: new Error('password authentication failed for postgresql://user:hunter2@host/db') })
  const result = await run(create('Webshop'))
  assert.equal(result.code, 5)
  assert.deepEqual(result.out, [])
  assert.ok(!result.all.includes('hunter2'), result.all)
})

test('creating and revoking leave an activity entry with who, why, the name and the id, never the token or its hash', async () => {
  const { rows, log, run } = setup()
  const token = (await run(create('Webshop'))).out[0]!
  await run(revoke('id-1'))
  assert.deepEqual(log.map((entry) => [entry.entityType, entry.entityId, entry.action, entry.tag, entry.userId, entry.metadata]), [
    ['SETTING', 'id-1', 'shop_api_credential_created', 'settings', null, { by: 'Operator', reason: 'new web server', name: 'Webshop', id: 'id-1' }],
    ['SETTING', 'id-1', 'shop_api_credential_revoked', 'settings', null, { by: 'Operator', reason: 'new web server', name: 'Webshop', id: 'id-1' }],
  ])
  assert.match(String(log[0]!.description), /Webshop.*created.*Operator/)
  assert.match(String(log[1]!.description), /Webshop.*revoked.*Operator/)
  assert.ok(!JSON.stringify(log).includes(token) && !JSON.stringify(log).includes(rows[0]!.tokenHash))
  // Nothing changed, nothing recorded.
  await run(revoke('id-1'))
  await run(revoke('id-9'))
  await run(create('Webshop'))
  assert.equal(log.length, 2)
})

test('where the activity entry cannot be written nothing is changed and no token is shown', async () => {
  const failing = setup({ logFail: new Error('log down') })
  const created = await failing.run(create('Webshop'))
  assert.equal(created.code, 5)
  assert.deepEqual(created.out, [])
  assert.equal(failing.rows.length, 0)
})

test('create and revoke ask who and why', async () => {
  const { rows, run } = setup()
  for (const argv of [
    ['create', '--name', 'a'], ['create', '--name', 'a', '--by', 'Operator'], ['create', '--name', 'a', '--reason', 'why'],
    ['create', '--name', 'a', '--by', 'x@example.com', '--reason', 'why'], ['create', '--name', 'a', '--by', 'x'.repeat(81), '--reason', 'why'],
    ['create', '--name', 'a', '--by', 'Operator', '--reason', 'x'.repeat(501)], ['create', '--name', 'a', '--by', '  ', '--reason', 'why'],
    ['revoke', '--id', 'id-1'],
  ]) {
    assert.equal((await run(argv)).code, 3, JSON.stringify(argv))
  }
  assert.equal(rows.length, 0)
})

test('the documented command keeps npm\'s own lines out of standard output', async () => {
  const { readFileSync } = await import('node:fs')
  const usage = (await setup().run([])).err.join()
  for (const [where, text] of [['usage', usage], ['script', readFileSync('scripts/shop-api-credential.ts', 'utf8')], ['docs', readFileSync('docs/cart-engine.md', 'utf8')]]) {
    assert.ok(text!.includes('npm run --silent shop-api:credential -- create'), where)
    assert.ok(!/npm run shop-api:credential -- (create|list|revoke)/.test(text!), where)
  }
})

test('without a database address nothing is attempted', async () => {
  const url = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  try {
    const err: string[] = []
    assert.equal(await runShopApiCredentialCli({ argv: ['list'], stderr: { error: (m: string) => err.push(m) } }), 3)
    assert.match(err.join(), /DATABASE_URL is not set/)
  } finally {
    if (url !== undefined) process.env.DATABASE_URL = url
  }
})

test('--by and --reason take the characters a name takes, and no value may hold a token', async () => {
  const pasted = `o3dshop_${'a'.repeat(64)}`
  const { rows, log, run } = setup()
  await run(create('Webshop'))
  for (const [option, value] of [['--by', 'two\nlines'], ['--reason', 'bell\u0007'], ['--reason', 'pohs\u202eweb'], ['--by', 'two\u2028lines']]) {
    const argv = ['revoke', '--id', 'id-1', ...WHO]
    argv[argv.indexOf(option!) + 1] = value!
    assert.equal((await run(argv)).code, 3, JSON.stringify([option, value]))
  }
  for (const argv of [create(pasted), ['create', '--name', 'B', '--by', pasted, '--reason', 'r'], ['revoke', '--id', 'id-1', '--by', 'Op', '--reason', `old ${pasted}`]]) {
    const result = await run(argv)
    assert.equal(result.code, 3, argv.join(' '))
    assert.ok(!result.all.includes('o3dshop_a'), result.all)
  }
  assert.deepEqual([rows.length, rows[0]!.revokedAt, log.length], [1, null, 1])
})

test('the token prefix is written in one place', async () => {
  const { readFileSync } = await import('node:fs')
  for (const file of ['scripts/shop-api-credential.ts', 'lib/domain/cart/http/service-auth.ts']) assert.doesNotMatch(readFileSync(file, 'utf8'), /'o3dshop_'/, file)
})
