import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { classifyDatabaseCollation, COLLATION_PROBE_SQL } from '../../lib/db/database-collation.mjs'

test('C-family collations on libc or builtin pass', () => {
  for (const c of ['C', 'POSIX', 'C.UTF-8', 'c.utf8']) {
    assert.equal(classifyDatabaseCollation({ collate: c, ctype: c, provider: 'c' }), 'C_FAMILY', c)
  }
  assert.equal(classifyDatabaseCollation({ collate: 'C.UTF-8', ctype: 'C.UTF-8', provider: 'b' }), 'C_FAMILY')
  assert.equal(classifyDatabaseCollation({ collate: 'C', ctype: 'C', provider: null }), 'C_FAMILY', 'PG14 has no provider column')
})

test('locale-driven collations are reported with detail', () => {
  assert.equal(
    classifyDatabaseCollation({ collate: 'en_GB.UTF-8', ctype: 'en_GB.UTF-8', provider: 'c' }),
    'NON_C collate=en_GB.UTF-8 ctype=en_GB.UTF-8 provider=libc',
  )
  assert.match(classifyDatabaseCollation({ collate: 'C', ctype: 'en_US.UTF-8', provider: 'c' }), /^NON_C /, 'ctype alone matters for lower()')
  assert.match(classifyDatabaseCollation({ collate: 'C', ctype: 'C', provider: 'i' }), /^NON_C .*provider=icu/, 'ICU orders by ICU rules')
})

test('an unreadable row is UNKNOWN, never a pass', () => {
  assert.match(classifyDatabaseCollation(undefined), /^UNKNOWN /)
  assert.match(classifyDatabaseCollation({ collate: null, ctype: null, provider: null }), /^UNKNOWN /)
})

test('the probe SQL is version tolerant and update.sh only warns on the collation verdict', () => {
  assert.match(COLLATION_PROBE_SQL, /to_jsonb\(d\)->>'datlocprovider'/)
  const update = readFileSync('scripts/update.sh', 'utf8')
  const at = update.indexOf('db_collation_out=""')
  assert.ok(at > 0 && at < update.indexOf('header "Building the application"'))
  const block = update.slice(at, update.indexOf('header "Building the application"'))
  assert.match(block, /NON_C\\ \*\) warn /)
  assert.doesNotMatch(block, /\bdie\b/)
})
