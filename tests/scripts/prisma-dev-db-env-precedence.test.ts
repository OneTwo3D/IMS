import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { scratchRoot } from '../helpers/scratch-root'

const REPO = process.cwd()

/** A throwaway checkout holding only the helper script, a fake `npx` that echoes what it received, and the given env files. */
function fixture(t: TestContext, files: Record<string, string>) {
  const dir = mkdtempSync(join(scratchRoot(), 'ims-prisma-dev-db-env-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'prisma'))
  mkdirSync(join(dir, 'fakebin'))
  copyFileSync(join(REPO, 'scripts/prisma-dev-db.sh'), join(dir, 'scripts/prisma-dev-db.sh'))
  copyFileSync(join(REPO, 'prisma/schema.prisma'), join(dir, 'prisma/schema.prisma'))
  writeFileSync(join(dir, 'fakebin/npx'), '#!/bin/sh\necho "DATABASE_URL=$DATABASE_URL"\necho "OTHER=$OTHER_SETTING"\necho "ARGS=$*"\n')
  chmodSync(join(dir, 'fakebin/npx'), 0o755)
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  return dir
}

function run(dir: string, env: Record<string, string>, command = 'status') {
  const result = spawnSync('bash', [join(dir, 'scripts/prisma-dev-db.sh'), command], {
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'fakebin')}:${process.env.PATH}`, ...env } as unknown as NodeJS.ProcessEnv,
  })
  return { code: result.status, out: result.stdout, err: result.stderr }
}

const FILE_URL = 'postgresql://filerole:filepw@127.0.0.1:1/from_dot_env'
const CALLER_URL = 'postgresql://caller:callerpw@127.0.0.1:1/from_caller'

test('an exported DATABASE_URL wins over .env.local and .env; the env file does not replace it', (t) => {
  const dir = fixture(t, { '.env.local': `DATABASE_URL=${FILE_URL}\n`, '.env': 'DATABASE_URL=postgresql://x:y@127.0.0.1:1/other\n' })
  const { code, out } = run(dir, { DATABASE_URL: CALLER_URL })
  assert.equal(code, 0)
  assert.match(out, new RegExp(`^DATABASE_URL=${CALLER_URL}$`, 'm'))
})

test('the env file fills a DATABASE_URL the caller did not set (and an empty one counts as unset)', (t) => {
  const dir = fixture(t, { '.env.local': `DATABASE_URL=${FILE_URL}\n` })
  for (const env of [{} as Record<string, string>, { DATABASE_URL: '' }]) {
    const { code, out, err } = run(dir, env)
    assert.equal(code, 0)
    assert.match(out, new RegExp(`^DATABASE_URL=${FILE_URL}$`, 'm'))
    assert.match(err, /DATABASE_URL from \.env\.local: 127\.0\.0\.1:1\/from_dot_env/)
  }
})

test('every variable behaves the same way: the env file fills unset ones and never overrides a set one', (t) => {
  const dir = fixture(t, { '.env': `DATABASE_URL=${FILE_URL}\nOTHER_SETTING=from_file\n` })
  assert.match(run(dir, {}).out, /^OTHER=from_file$/m)
  assert.match(run(dir, { OTHER_SETTING: 'from_caller' }).out, /^OTHER=from_caller$/m)
})

test('.env.local is still preferred to .env when the caller sets nothing', (t) => {
  const dir = fixture(t, { '.env.local': `DATABASE_URL=${FILE_URL}\n`, '.env': 'DATABASE_URL=postgresql://x:y@127.0.0.1:1/other\n' })
  assert.match(run(dir, {}).out, /from_dot_env/)
})

test('the message names where the URL came from by host and database only, never the credentials', (t) => {
  const dir = fixture(t, { '.env': `DATABASE_URL=${FILE_URL}\n` })
  const fromCaller = run(dir, { DATABASE_URL: CALLER_URL })
  assert.match(fromCaller.err, /DATABASE_URL from environment: 127\.0\.0\.1:1\/from_caller/)
  const fromFile = run(dir, {})
  for (const text of [fromCaller.err, fromFile.err]) {
    assert.equal(/callerpw|filepw|filerole|caller:/.test(text), false, text)
  }
})

test('IMS_SKIP_ENV_FILE=1 still skips the env files altogether', (t) => {
  const dir = fixture(t, { '.env': `DATABASE_URL=${FILE_URL}\n` })
  const skipped = run(dir, { DATABASE_URL: CALLER_URL, IMS_SKIP_ENV_FILE: '1' })
  assert.match(skipped.out, new RegExp(`^DATABASE_URL=${CALLER_URL}$`, 'm'))
  assert.equal(run(dir, { IMS_SKIP_ENV_FILE: '1' }).code, 1, 'with nothing exported and the files skipped there is no DATABASE_URL')
})

test('IMS_GENERATE_OUTPUT_DIR generates through a schema copy pointing at that directory and leaves prisma/schema.prisma alone', (t) => {
  const dir = fixture(t, {})
  const outDir = join(dir, 'generated-elsewhere')
  const before = readFileSync(join(dir, 'prisma/schema.prisma'), 'utf8')
  const fake = join(dir, 'fakebin/npx')
  // The fake npx prints the generator output line of the schema it was handed.
  writeFileSync(fake, '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "--schema" ] && schema="$2"; shift; done\ngrep -E "^[[:space:]]*output" "$schema"\n')
  chmodSync(fake, 0o755)
  const { code, out } = run(dir, { DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/d', IMS_GENERATE_OUTPUT_DIR: outDir }, 'generate')
  assert.equal(code, 0)
  assert.match(out, new RegExp(`output\\s*=\\s*"${outDir}"`))
  assert.equal(readFileSync(join(dir, 'prisma/schema.prisma'), 'utf8'), before)
})
