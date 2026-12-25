import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  ACCOUNTING_BINDING_ROW_ORDER,
  orderedAccountingBindingWrites,
  runOrderedAccountingBindingWrites,
} from '@/lib/connectors/accounting-binding-lock-order'

/**
 * o3d-2w2j — ONE ACQUISITION ORDER FOR THE ROWS OF A BINDING, ENFORCED BY A FUNCTION.
 *
 * `disconnect()` took the token row before the pin, which is the reverse of every writer that
 * establishes a binding: a disconnect and a concurrent consent each end up holding the row the other
 * needs next, and Postgres resolves that by killing one of them as a deadlock victim. Not a
 * correctness hole — the pin/receipt/witness logic is untouched by the order — but a LIVENESS hazard
 * on the auth path, which is the path an operator reaches for when they are already mid-incident.
 *
 * THE FIRST FIX REORDERED THE STATEMENTS AND WROTE THE RULE DOWN BESIDE THEM. This one makes the rule
 * uncallable-and-then-ignorable: the order lives in `ACCOUNTING_BINDING_ROW_ORDER`, and every writer
 * of more than one binding row hands its statements to `orderedAccountingBindingWrites` KEYED BY ROW.
 * A caller cannot express an order at all, so it cannot express the wrong one — which matters because
 * this rule has already been broken twice by writers who did not know it existed.
 */

test('o3d-2w2j: the canonical order is pin, then token row, then witness', () => {
  // STATED, not derived from a caller — so reversing the constant AND every caller together still
  // fails. The pin is first because `settings.key` is a PRIMARY KEY and the P2002 on it is the
  // ARBITER that decides which of two concurrent consents wins; it can only arbitrate if it happens
  // before either transaction has touched anything else.
  assert.deepEqual([...ACCOUNTING_BINDING_ROW_ORDER], ['pin', 'token', 'witness'])
})

test('o3d-2w2j: the order comes from the helper, not from how the caller spelt it', () => {
  // THE POINT OF THE HELPER. A future editor who moves these properties around — or who adds one in
  // the wrong place — cannot change the acquisition order, because the spelling is not what decides
  // it. This is the property a comment beside the statements could never have.
  const spelt = orderedAccountingBindingWrites({ witness: 'W', token: 'T', pin: 'P' })
  assert.deepEqual(spelt, ['P', 'T', 'W'])
  assert.deepEqual(orderedAccountingBindingWrites({ pin: 'P', token: 'T', witness: 'W' }), spelt,
    'both spellings produce the same sequence')
})

test('o3d-2w2j: a writer that touches only some of the rows gets back only those, still ordered', () => {
  // A connector with no release witness supplies two of the three. Omitting a row must not
  // insert a hole or reorder what is left.
  assert.deepEqual(orderedAccountingBindingWrites({ token: 'T', pin: 'P' }), ['P', 'T'])
  assert.deepEqual(orderedAccountingBindingWrites({ witness: 'W' }), ['W'])
  assert.deepEqual(orderedAccountingBindingWrites({}), [])
})

test('o3d-2w2j: the interactive runner awaits each step before starting the next', async () => {
  // SEQUENTIAL BY CONSTRUCTION. A `Promise.all` here would hand the acquisitions back to the
  // scheduler, which is the same defect with no order at all rather than the wrong one — so this
  // records ENTRY and EXIT and asserts they never interleave.
  const trace: string[] = []
  const step = (name: string) => async () => {
    trace.push(`${name}:start`)
    await new Promise((resolve) => setTimeout(resolve, name === 'pin' ? 5 : 0))
    trace.push(`${name}:end`)
  }

  await runOrderedAccountingBindingWrites({ witness: step('witness'), token: step('token'), pin: step('pin') })

  assert.deepEqual(trace, [
    'pin:start', 'pin:end', 'token:start', 'token:end', 'witness:start', 'witness:end',
  ])
})

test('o3d-2w2j: a step that throws stops the sequence, so nothing after it is acquired', async () => {
  // Load-bearing for `bindXeroTenant`: the pin step is the one that throws `XeroBindingRace`, and the
  // refusal it produces says "nothing was stored". That is only true if the token row was never
  // touched — which is what this asserts, at the runner rather than at the caller.
  const trace: string[] = []
  await assert.rejects(
    runOrderedAccountingBindingWrites({
      pin: async () => { trace.push('pin'); throw new Error('another callback won the race') },
      token: async () => { trace.push('token') },
      witness: async () => { trace.push('witness') },
    }),
    /won the race/,
  )
  assert.deepEqual(trace, ['pin'], 'the token row and the witness were never reached')
})

/* ------------------------------------------------------------------------------------------------
 * AND EVERY ACQUIRER GOES THROUGH IT — INCLUDING THE THIRD ONE.
 * ---------------------------------------------------------------------------------------------- */

test('o3d-2w2j: every writer of more than one binding row acquires them through the helper', () => {
  const xeroAuth = readFileSync('lib/connectors/xero/auth.ts', 'utf8')
  const guard = readFileSync('lib/connectors/xero/tenant-guard.ts', 'utf8')

  const body = (source: string, from: string, to: string) => {
    const start = source.indexOf(from)
    assert.ok(start > -1, `could not locate ${from}`)
    const end = source.indexOf(to, start)
    return source.slice(start, end === -1 ? undefined : end)
  }

  // 1. The binding transaction — interactive, so it uses the awaiting runner.
  const bind = body(xeroAuth, 'async function bindXeroTenant(', 'class XeroBindingRace')
  assert.match(bind, /await runOrderedAccountingBindingWrites\(\{/)
  for (const row of ACCOUNTING_BINDING_ROW_ORDER) {
    assert.match(bind, new RegExp(`${row}: async \\(\\) => \\{`), `the binding names its ${row} step`)
  }

  // 2. The Xero disconnect — the inversion this issue was filed for. Prisma promises are lazy, so the
  //    array `$transaction` receives is the helper's output whatever order the properties are in.
  const disconnect = body(xeroAuth, 'export async function disconnect(', 'clearXeroReferenceCache()')
  assert.match(disconnect, /\.\.\.orderedAccountingBindingWrites\(\{/)
  assert.match(disconnect, /pin: db\.setting\.deleteMany\(\{ where: \{ key: XERO_EXPECTED_TENANT_KEY \} \}\)/)
  assert.match(disconnect, /token: db\.accountingToken\.deleteMany\(\{ where: \{ connector: XERO_CONNECTOR \} \}\)/)
  assert.match(disconnect, /witness: db\.setting\.deleteMany\(\{ where: \{ key: XERO_PIN_RELEASE_WITNESS_KEY \} \}\)/)
  // MUTATION THAT KILLS THIS TEST: spelling the three back into the `$transaction` array by hand, in
  // any order. That is exactly the shape the first fix left behind, and the shape that was wrong
  // before it.
  assert.ok(!/\$transaction\(\[\s*\n\s*db\.(setting|accountingToken)\./.test(disconnect),
    'the binding rows must not be spelt straight into the transaction array')

  // 3. Any further connector that acquires more than one binding row must be added here: the census
  //    question ("who else acquires more than one binding row?") is the valuable part of this test.

  // 4. The raw-SQL writer the provisioner and the recovery script share.
  assert.match(guard, /return orderedAccountingBindingWrites<XeroPinSqlStatement>\(\{/)
})

test('o3d-2w2j: the raw-SQL pin establishment really emits pin, token, witness', async () => {
  // Behavioural, not structural: the helper decides the order, so this proves the keys were attached
  // to the right statements. Reversing pin/token in the source object leaves this test red.
  const { xeroPinEstablishmentStatements } = await import('@/lib/connectors/xero/tenant-guard')
  const statements = xeroPinEstablishmentStatements('5c949ed5-demo-order')

  assert.equal(statements.length, 3)
  assert.match(statements[0].text, /insert into settings/, 'pin first — the trigger consumes the release from it')
  assert.match(statements[1].text, /update accounting_tokens/, 'then the token row')
  assert.match(statements[2].text, /delete from settings/, 'then the witness')
})

test('o3d-2w2j r2: the wholesale reset is routed through it after all, and why the first reason was wrong', () => {
  // ROUND 1 EXCLUDED IT, on the ground that `resetDatabase` "deletes whole TABLES, not the named rows
  // of one binding, so there is nothing for the helper to key on". Codex refuted that (r2, MEDIUM): a
  // whole-table DELETE is not an absence of row acquisitions, it is EVERY row acquisition in scan
  // order, so `setting.deleteMany({})` locks the pin AND the witness — and the
  // `xero_pin_write_consumes_release` trigger takes the token and THEN the witness, which is the
  // inverted pair.
  //
  // The behaviour — the acquisition ORDER, and the exclusion that keeps the bulk delete out of it —
  // is pinned in tests/accounting/reset-binding-lock-order.test.ts, which drives the real action. What
  // is checked here is only that the writer goes through the one helper, because that is this file's
  // subject.
  const reset = readFileSync('app/actions/reset.ts', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const wipe = reset.slice(reset.indexOf('lockIntegrationPluginSelection(tx)'))
  assert.match(wipe, /runOrderedAccountingBindingWrites\(\{/,
    'the wipe takes the binding rows through the one order like every other writer')
  assert.ok(!/tx\.setting\.deleteMany\(\{\}\)/.test(wipe),
    'and no bare whole-table settings delete is left to acquire them in scan order')
  assert.match(wipe, /notIn: \[\.\.\.ACCOUNTING_BINDING_SETTING_KEYS\]/,
    'the bulk delete that follows excludes them, so it cannot re-enter the cycle one statement later')
})

test('o3d-2w2j r2: the ONE writer still not routed through it, re-checked rather than restated', () => {
  // The provisioner's `clearTenantPin` was the other stated exclusion, and after one exclusion proved
  // wrong the remaining one is worth no benefit of the doubt. It survives, and the reason is
  // verifiable rather than asserted: the sequence is FORCED BY DATA DEPENDENCE, and the order it is
  // forced into is the canonical one.
  //
  //   1. the pin DELETE's `returning value` feeds `cleared`,
  //   2. `cleared` is the parameter of the token UPDATE, whose own `returning` feeds `stamped.rows`,
  //   3. and `row.pinReleasedGeneration` from those rows is what the witness INSERT is built from.
  //
  // There is no order left for a helper to choose, and the thunks the helper takes cannot carry a
  // value from one step to the next in any case. All three positions are checked, not just the first
  // two: an unchecked third is exactly how the reset's exclusion went unexamined.
  const provision = readFileSync('scripts/provision-xero-demo.ts', 'utf8')
  const clear = provision.slice(provision.indexOf('async function clearTenantPin('))
  const del = clear.indexOf("delete from settings where key = 'xero_expected_tenant_id'")
  const upd = clear.indexOf('update accounting_tokens')
  const ins = clear.indexOf("insert into settings (key, value, \"updatedAt\") values ('xero_pin_release_witness'")
  assert.ok(del > -1 && upd > del, 'the pin is deleted before the token row is stamped')
  assert.ok(ins > upd, 'and the witness is written after it — pin, token, witness, the canonical order')

  // THE DEPENDENCE ITSELF, which is the whole of the exclusion's argument.
  assert.match(clear.slice(del, upd), /returning value/, 'the pin DELETE returns what the UPDATE needs')
  assert.match(clear.slice(upd, ins), /returning "tenantId", "pinReleasedTenantId", "pinReleasedGeneration"/,
    'and the UPDATE returns what the witness INSERT is built from')
  assert.match(clear.slice(ins), /row\.pinReleasedGeneration/,
    'which it really does use, so the third step depends on the second')
})

/* ------------------------------------------------------------------------------------------------
 * THE RAW-SQL PIN WRITER TAKES THE BIND'S LOCKS FIRST.
 * ---------------------------------------------------------------------------------------------- */

test('the raw pin writer takes the advisory lock and the mapping row locks before every read and write', async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  const statements: string[] = []
  const db = {
    async query(text: string) {
      statements.push(text.replace(/\s+/g, ' ').trim())
      if (/pg_current_xact_id_if_assigned/.test(text)) return { rows: [{ in_tx: true }] }
      if (/count\(\*\)/.test(text)) return { rows: [{ n: 0 }] }
      return { rows: [] }
    },
  }
  await establishXeroPinRaw(db, 'tenant-new')

  const advisory = statements.findIndex((s) => /pg_advisory_xact_lock/.test(s))
  const rowLock = statements.findIndex((s) => /FOR UPDATE/.test(s))
  const firstRead = statements.findIndex((s) => /^select (key, value|count)/.test(s))
  const firstPinWrite = statements.findIndex((s) => /xero_expected_tenant_id|accounting_tokens/.test(s))
  assert.equal(advisory, 0, 'the advisory lock is the first statement, as in bindXeroTenant')
  assert.ok(rowLock > advisory && rowLock < firstRead, 'the mapping rows are row-locked before the first decision read')
  assert.ok(firstPinWrite > rowLock, 'and the pin is written only after both locks')
  assert.match(statements[rowLock], /xero_inventory_account.*xero_transit_account|ANY\(\$1::text\[\]\)/)
})

test('the raw pin writer refuses to run outside a transaction', async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  const written: string[] = []
  const db = {
    async query(text: string) {
      if (/pg_current_xact_id_if_assigned/.test(text)) return { rows: [{ in_tx: false }] }
      written.push(text)
      return { rows: [] }
    },
  }
  await assert.rejects(() => establishXeroPinRaw(db, 'tenant-new'), /inside one transaction/)
  assert.ok(!written.some((s) => /xero_expected_tenant_id|accounting_tokens/.test(s)), 'no pin statement ran')
})

test('the raw pin writer reuses the shared lock helper rather than spelling its own lock SQL', () => {
  const source = readFileSync('lib/connectors/xero/raw-pin-establishment.ts', 'utf8')
  assert.match(source, /lockAccountingMappingSelection\(/)
  assert.ok(!/pg_advisory_xact_lock|FOR UPDATE/.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')),
    'the lock SQL lives in integration-plugin-selection-lock.ts only')
})
