import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { runShopApiCredentialCli } from '../../scripts/shop-api-credential'

/** `npm run shop-api:credential`: create, revoke and list the shop's service credentials. Only a stand-in database is used. */

type Row = { id: string; name: string; tokenHash: string; revokedAt: Date | null; lastSeenAt: Date | null; createdAt: Date }

function setup(opts: { fail?: Error } = {}) {
  const rows: Row[] = []
  const db = {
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
  return { rows, run }
}

test('create prints the token once, alone on standard output, and stores only its hash', async () => {
  const { rows, run } = setup()
  const result = await run(['create', '--name', '  Webshop  '])
  assert.equal(result.code, 0, result.all)
  assert.equal(result.out.length, 1)
  const token = result.out[0]!
  assert.match(token, /^o3dshop_[0-9a-f]{64}$/)
  assert.equal(result.all.split(token).length, 2, 'once')
  assert.equal(rows[0]!.name, 'Webshop')
  assert.equal(rows[0]!.tokenHash, createHash('sha256').update(token).digest('hex'))
  assert.ok(!JSON.stringify(rows).includes(token))
  assert.ok(!result.all.includes(rows[0]!.tokenHash))
  const second = await run(['create', '--name', 'Other'])
  assert.notEqual(second.out[0], token)
})

test('create refuses a name already in use', async () => {
  const { rows, run } = setup()
  await run(['create', '--name', 'Webshop'])
  const result = await run(['create', '--name', 'Webshop'])
  assert.equal(result.code, 3)
  assert.match(result.err.join(), /already in use/)
  assert.deepEqual(result.out, [])
  assert.equal(rows.length, 1)
})

test('a name is 1 to 60 printable characters', async () => {
  const { rows, run } = setup()
  for (const name of ['', '   ', 'x'.repeat(61), 'two\nlines', 'bell\u0007']) {
    const result = await run(['create', '--name', name])
    assert.equal(result.code, 3, JSON.stringify(name))
    assert.deepEqual(result.out, [])
  }
  assert.equal(rows.length, 0)
  assert.equal((await run(['create', '--name', 'x'.repeat(60)])).code, 0)
})

test('revoke sets revokedAt, keeps the first date on a second run and says so', async () => {
  const { rows, run } = setup()
  await run(['create', '--name', 'Webshop'])
  const first = await run(['revoke', '--id', 'id-1'], new Date('2026-12-25T12:00:00Z'))
  assert.equal(first.code, 0, first.all)
  assert.deepEqual(rows[0]!.revokedAt, new Date('2026-12-25T12:00:00Z'))
  const again = await run(['revoke', '--id', 'id-1'], new Date('2026-12-26T12:00:00Z'))
  assert.equal(again.code, 0)
  assert.match(again.all, /already revoked.*2026-12-25T12:00:00\.000Z/)
  assert.deepEqual(rows[0]!.revokedAt, new Date('2026-12-25T12:00:00Z'))
})

test('revoke of an unknown id exits non-zero', async () => {
  const { run } = setup()
  const result = await run(['revoke', '--id', 'id-9'])
  assert.equal(result.code, 3)
  assert.match(result.err.join(), /No credential has that id/)
})

test('list prints ids, names and dates and no hash', async () => {
  const { rows, run } = setup()
  assert.match((await run(['list'])).all, /No credentials/)
  await run(['create', '--name', 'Webshop'])
  await run(['create', '--name', 'Old shop'])
  await run(['revoke', '--id', 'id-2'], new Date('2026-12-25T12:00:00Z'))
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
  for (const argv of [[], [pasted], ['create'], ['create', '--name'], ['create', pasted, 'x'], ['create', '--name', 'a', pasted], ['revoke', '--name', pasted], ['list', pasted], ['delete', '--id', pasted], ['revoke', '--id', pasted]]) {
    const result = await run(argv)
    assert.equal(result.code, 3, JSON.stringify(argv))
    assert.ok(!result.all.includes(pasted), result.all)
  }
})

test('a database failure is reported by its class only', async () => {
  const { run } = setup({ fail: new Error('password authentication failed for postgresql://user:hunter2@host/db') })
  const result = await run(['create', '--name', 'Webshop'])
  assert.equal(result.code, 5)
  assert.deepEqual(result.out, [])
  assert.ok(!result.all.includes('hunter2'), result.all)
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
