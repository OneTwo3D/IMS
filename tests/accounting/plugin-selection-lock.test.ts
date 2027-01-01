import { ACCOUNTING_CONNECTORS, type AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import test, { mock } from 'node:test'

import { ACCOUNTING_CONNECTOR_SELECTION_LOCK_KEY } from '@/lib/db/advisory-locks'
import {
  INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER,
  INTEGRATION_PLUGIN_SETTING_KEYS,
} from '@/lib/integration-plugin-keys'
import { resolveActiveAccountingConnector } from '@/lib/integration-plugin-selection-lock'
import { SETTING_ENV_FALLBACKS } from '@/lib/settings-store'

// ---------------------------------------------------------------------------
// o3d-osl8 round 6, finding 1 — the exclusivity rule was validated BEFORE the lock was acquired.
//
// THE BUG. saveIntegrationPluginState accepts a PARTIAL payload, so it checked the rule against the
// RESULTING state: current state, overlaid with the keys being written. Correct in shape, and
// worthless in practice, because "current state" was read through the ordinary pooled client
// BEFORE the locked transaction opened. Two concurrent partial requests each observed both
// accounting connectors disabled, each enabling a different one, their writes
// serialized behind the lock — and the committed result was BOTH ENABLED. Nothing revisits that
// state afterwards, and getActiveConnector resolves Xero-first, so the invalid state is silent:
// the operator sees the connector they did not choose, and the orphan-cancel sweep decides what to
// discard from it.
//
// THE FIX. lockIntegrationPluginSelection: acquire the advisory lock, materialise the plugin rows,
// row-lock them FOR UPDATE, and read the state THROUGH the transaction client — then validate, then
// write, then commit. The state validated is the state written against.
//
// THE DOUBLE. `db` here is a real (in-memory) settings store with a real serialization discipline:
// $transaction runs callbacks one at a time, which is what pg_advisory_xact_lock does to writers
// that take it. That is deliberate — a double whose $transaction ran callbacks concurrently would
// let the fixed code produce the bug, and a double that ran them serially but let the read happen
// outside would let the broken code pass. Both halves have to be modelled or the test proves
// nothing.
// ---------------------------------------------------------------------------

type UpsertArgs = { where: { key: string }; create: { key: string; value: string }; update: { value: string } }

const store = new Map<string, string>()

const state = {
  /** Every settings key written, in commit order. */
  writes: [] as string[],
  /** Raw statements issued inside transactions, in order. */
  raw: [] as string[],
  /** Reads that went through the POOLED client rather than a transaction. Must stay at zero. */
  pooledReads: [] as string[][],
  /** How many transactions were open at once. The lock means: never more than one. */
  openTransactions: 0,
  maxConcurrentTransactions: 0,
  /** What the (mocked) crontab reconciliation reports after a committed write. */
  cronResult: { success: true } as { success: boolean; error?: string },
  /**
   * …or what it THROWS instead of returning (round 8, finding 1). A double that can only RETURN a
   * failure cannot show the defect: the round-7 fix classified returned failures and let thrown
   * ones escape the union entirely.
   */
  cronThrows: null as Error | null,
  /** Likewise for the post-commit activity-log write, which is an `await` after the commit too. */
  logActivityThrows: null as Error | null,
  /** Paths revalidated after the action returned. */
  revalidated: [] as string[],
  /** How many settings writes had landed when the scheduler reconciliation was invoked. */
  cronCalledAfterWrites: -1,
  /** …and whether a transaction was still open at that moment. */
  openTransactionsWhenCronRan: -1,
}

function reset() {
  store.clear()
  state.writes = []
  state.raw = []
  state.pooledReads = []
  state.openTransactions = 0
  state.maxConcurrentTransactions = 0
  state.cronResult = { success: true }
  state.cronThrows = null
  state.logActivityThrows = null
  state.revalidated = []
  state.cronCalledAfterWrites = -1
  state.openTransactionsWhenCronRan = -1
}

const setting = {
  findMany: async ({ where }: { where?: { key?: { in?: string[] } } }) => {
    const keys = where?.key?.in ?? [...store.keys()]
    state.pooledReads.push(keys)
    return keys.filter((key) => store.has(key)).map((key) => ({ key, value: store.get(key)! }))
  },
  findUnique: async ({ where }: { where: { key: string } }) => {
    state.pooledReads.push([where.key])
    return store.has(where.key) ? { key: where.key, value: store.get(where.key)! } : null
  },
  upsert: async ({ where, create, update }: UpsertArgs) => {
    const value = store.has(where.key) ? update.value : create.value
    store.set(where.key, value)
    state.writes.push(`${where.key}=${value}`)
    return { key: where.key, value }
  },
}

/** The same models, reached through a transaction. Reads here are NOT counted as pooled. */
const txSetting = {
  ...setting,
  findMany: async ({ where }: { where?: { key?: { in?: string[] } } }) => {
    const keys = where?.key?.in ?? [...store.keys()]
    return keys.filter((key) => store.has(key)).map((key) => ({ key, value: store.get(key)! }))
  },
}

function renderSql(strings: TemplateStringsArray, values: unknown[]) {
  return strings.raw.map((s, i) => s + (i < values.length ? JSON.stringify(values[i]) : '')).join('')
}

const txClient = {
  setting: txSetting,
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = renderSql(strings, values)
    state.raw.push(sql)
    // Model the materialising INSERT: rows that do not exist appear at their default.
    if (/INSERT INTO settings/i.test(sql)) {
      for (const key of INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER) if (!store.has(key)) store.set(key, 'false')
    }
    return 1
  },
  $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = renderSql(strings, values)
    state.raw.push(sql)
    return [...INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER]
      .filter((key) => store.has(key))
      .map((key) => ({ key, value: store.get(key)! }))
  },
}

/**
 * Serialized, because that is what the advisory lock does. Every transaction queues behind the one
 * before it, and `maxConcurrentTransactions` records that the model actually held.
 */
let txChain: Promise<unknown> = Promise.resolve()
async function runTransaction(callback: (tx: typeof txClient) => Promise<unknown>) {
  const run = txChain.then(async () => {
    state.openTransactions += 1
    state.maxConcurrentTransactions = Math.max(state.maxConcurrentTransactions, state.openTransactions)
    try {
      return await callback(txClient)
    } finally {
      state.openTransactions -= 1
    }
  })
  txChain = run.then(() => undefined, () => undefined)
  return run
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting,
      $transaction: (arg: unknown) =>
        typeof arg === 'function'
          ? runTransaction(arg as (tx: typeof txClient) => Promise<unknown>)
          : Promise.all(arg as unknown[]),
    },
  },
})

mock.module('@/lib/auth/server', {
  namedExports: {
    requireAuth: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
    requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
    requireAdmin: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
    requireFreshAdmin: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
    freshAuthFailureResult: () => null,
  },
})

mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async () => { if (state.logActivityThrows) throw state.logActivityThrows },
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: (path: string) => { state.revalidated.push(path) } } })
/**
 * INJECTABLE, not pinned to success (o3d-osl8 round 7, finding 1). A double that can only succeed
 * cannot show what the action does when the write has committed and the scheduler has not — which
 * was the entire defect.
 *
 * ROUND 9, FINDING 4 — this doubles `@/lib/crontab-reconcile`, not `@/app/actions/cron`. The
 * reconciliation moved out of the `'use server'` module precisely so a post-commit step does not
 * re-enter a permission gate that answers by THROWING `NEXT_REDIRECT`. A double left pointing at
 * the old module would have silently stopped intercepting anything, letting the real crontab work
 * run inside these tests — which is how the double is audited: the assertions below observe calls
 * through it, so a stale mock target fails loudly rather than passing vacuously.
 */
mock.module('@/lib/crontab-reconcile', {
  namedExports: {
    reconcileCrontab: async () => {
      state.cronCalledAfterWrites = state.writes.length
      state.openTransactionsWhenCronRan = state.openTransactions
      if (state.cronThrows) throw state.cronThrows
      return state.cronResult
    },
    readOwnCrontabResult: async () => ({ resolved: true, text: '', present: false }),
  },
})

async function savePlugins(patch: Record<string, boolean>) {
  const { saveIntegrationPluginState } = await import('@/app/actions/settings')
  return saveIntegrationPluginState(patch)
}

async function saveOnboarding(full: {
  woocommerce: boolean; xero: boolean; mintsoft: boolean
}) {
  const { saveOnboardingPluginState } = await import('@/app/actions/onboarding')
  return saveOnboardingPluginState(full)
}

function enabled(id: keyof typeof INTEGRATION_PLUGIN_SETTING_KEYS) {
  return store.get(INTEGRATION_PLUGIN_SETTING_KEYS[id]) === 'true'
}

test.beforeEach(reset)

// ---------------------------------------------------------------------------
// Finding 1 — the race itself.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// THE EXCLUSIVITY-REFUSAL CASES MOVED RATHER THAN WEAKENED.
// ---------------------------------------------------------------------------
//
// Cases in this file used to produce a REFUSED save from an `accounting` exclusivity group (two
// accounting connectors):
//
//   * 'two concurrent PARTIAL enables cannot leave BOTH accounting connectors on'
//   * 'a partial write racing the ONBOARDING step cannot produce both either'
//   * 'a partial enable is refused against the state the ONBOARDING step just committed'
//   * 'a refused write commits NOTHING — not even the keys that were individually legal'
//   * 'a REFUSAL still commits nothing and revalidates nothing'
//
// With one accounting connector registered there is no `accounting` group (a one-member group can never
// conflict, so it reads as an enforced rule and enforces nothing), and no `shopping` group either. The
// one group is `wms`, whose ids are DERIVED from the registry — and
// this file registers only Mintsoft, so no conflict is reachable here at all.
//
// THEY ARE NOT LOST. Every one of those properties is asserted in
// `tests/wms-single-connector-exclusivity.test.ts`, against the `wms` group, with a REGISTERED
// fictitious second connector (`acme-wms`) rather than a literal pair — including the concurrent
// two-partial-writes race ('two concurrent PARTIAL writes cannot assemble a two-WMS state between
// them') and 'the Settings writer refuses a second WMS connector, and stores nothing'. That file is
// the stronger home for them: a derived group with a registered second member is exactly what these
// were reaching for.
//
// WHAT IS GENUINELY GONE: coverage of a HAND-WRITTEN group (the two that remained were both
// hand-written), and coverage of an accounting pair specifically.

test('the validation reads through the TRANSACTION, not the pooled client', async () => {
  // The structural half of finding 1: a pooled read is unlocked by construction, so if one is used
  // to decide, the decision is unfenced however well the write is locked.
  await savePlugins({ xero: true })

  assert.deepEqual(state.pooledReads, [], 'nothing was read outside the transaction')
  assert.ok(
    state.raw.some((sql) => sql.includes(String(ACCOUNTING_CONNECTOR_SELECTION_LOCK_KEY))),
    'the connector-selection advisory lock was taken',
  )
  assert.ok(state.raw.some((sql) => /FOR UPDATE/i.test(sql)), 'and the plugin rows were row-locked')
  // Lock first, read second, write third. Any other order and the check is advisory.
  const lockAt = state.raw.findIndex((sql) => /pg_advisory_xact_lock/.test(sql))
  const readAt = state.raw.findIndex((sql) => /FOR UPDATE/i.test(sql))
  assert.ok(lockAt >= 0 && readAt > lockAt, 'the locked read follows the lock')
  assert.deepEqual(state.writes, ['plugin_xero_enabled=true'], 'and only the key that was asked for is written')
})

test('an unchanged-but-legal partial write still succeeds — the check must not refuse ordinary use', async () => {
  store.set(INTEGRATION_PLUGIN_SETTING_KEYS.xero, 'true')

  const result = await savePlugins({ woocommerce: true })

  assert.deepEqual(result, { status: 'saved' })
  assert.ok(enabled('xero') && enabled('woocommerce'))
})

// ---------------------------------------------------------------------------
// Round 7, finding 1 — a scheduler failure is NOT a rejected save.
//
// saveOnboardingPluginState commits every plugin flag in one locked transaction, and only THEN runs
// syncCrontab. The old return shape reported both a validation refusal and a post-commit scheduler
// failure as `{ success: false }`, and the wizard — its sole caller — restored the previous
// switches for either. The database and every runtime gate used the new connector while the
// operator was shown the old one.
// ---------------------------------------------------------------------------

test('a scheduler failure AFTER the commit is reported as committed, not as a refusal', async () => {
  state.cronResult = { success: false, error: 'crontab write failed: no crontab for ims' }

  const result = await saveOnboarding({
    woocommerce: true, xero: true, mintsoft: false,
  })

  assert.equal(result.status, 'scheduler-failed', 'not "refused" — the write is durable')
  assert.ok(result.status === 'scheduler-failed')
  assert.match(result.error, /crontab write failed/, 'and the scheduler reason is carried through')
  // THE ASSERTION THAT FAILS WHEN THIS REGRESSES: the selection really is in the database, so any
  // caller that rolls its UI back is showing something the database disagrees with.
  assert.ok(enabled('xero') && enabled('woocommerce'), 'the committed selection is stored')
  assert.deepEqual(
    result.pluginState,
    // EVERY REGISTERED ID, read back under the lock rather than echoed from the request. (It used
    // to be phrased as "six keys, not the five the payload carries"; the payload type is now the
    // whole id union, and removing the retired connectors took the count down to
    // four. The point is unchanged: this is the database's answer.)
    { woocommerce: true, xero: true, mintsoft: false },
    'and the COMMITTED state is returned, so the caller need not guess from its own copy',
  )
})

test('the committed selection is revalidated even when the scheduler fails', async () => {
  // Skipping revalidatePath on this path made the SERVER cache agree with the rolled-back UI, so a
  // reload did not recover the operator either.
  state.cronResult = { success: false, error: 'crontab write failed' }

  await saveOnboarding({ woocommerce: false, xero: true, mintsoft: false })

  assert.deepEqual(state.revalidated.sort(), ['/dashboard', '/onboarding'])
})

test('the scheduler is only consulted AFTER every plugin key has been written', async () => {
  // Ordering is what makes 'scheduler-failed' honest in the other direction too: if syncCrontab ran
  // inside (or before) the transaction, a scheduler failure could still mean nothing was written,
  // and calling that outcome "committed" would be the same lie mirrored.
  await saveOnboarding({ woocommerce: true, xero: true, mintsoft: false })

  // DERIVED, not a literal (o3d-remove-parked-connectors). It was `5`, which meant this case failed
  // for the wrong reason the moment a connector was added or removed. What it has to say is "every
  // registered plugin key was already written", so that is what it compares against.
  const { INTEGRATION_PLUGIN_IDS: PLUGIN_IDS_FOR_CRON } = await import('@/lib/integration-plugin-keys')
  assert.ok(PLUGIN_IDS_FOR_CRON.length > 0, 'the registry must not be empty, or this passes vacuously')
  assert.equal(
    state.cronCalledAfterWrites,
    PLUGIN_IDS_FOR_CRON.length,
    'every registered plugin key was already written when the scheduler ran',
  )
  assert.equal(state.openTransactionsWhenCronRan, 0, 'and the transaction had ended')
})

// ---------------------------------------------------------------------------
// Round 8, finding 1 — a THROWN post-commit failure is the same outcome as a RETURNED one.
//
// Round 7 wrote the classification by hand at one call site: `if (!cronResult.success) return
// { status: 'scheduler-failed', ... }`. A throw walks past that `if` and out of the action, and a
// rejected server action means "the outcome is unknown" to every caller — so the one fact that was
// certain (the write committed) was reported as the one thing nobody knew. syncCrontab throws
// readily: its own requirePermission, getCronSecret, getPublicAppUrl, its settings read and its
// activity-log write are all awaits that can reject.
// ---------------------------------------------------------------------------

test('a scheduler failure that THROWS is the same outcome as one that RETURNS', async () => {
  state.cronThrows = new Error('crontab: EACCES writing /var/spool/cron/ims')

  const result = await saveOnboarding({
    woocommerce: true, xero: true, mintsoft: false,
  })

  // THE ASSERTION THAT FAILS WITHOUT THE FIX: before the post-commit guard this call REJECTED, so
  // `await` here threw and the test never reached a status at all.
  assert.equal(result.status, 'scheduler-failed', 'not a rejection — the write is durable either way')
  assert.ok(result.status === 'scheduler-failed')
  assert.match(result.error, /EACCES/, 'the thrown reason is carried through, like a returned one')
  assert.deepEqual(
    result.pluginState,
    { woocommerce: true, xero: true, mintsoft: false },
    'with the committed selection, read back under the lock',
  )
  assert.ok(enabled('xero') && enabled('woocommerce'), 'and it really is stored')
})

test('a post-commit ACTIVITY LOG failure is not a rejected save either', async () => {
  // The same shape, one await earlier. logActivity has no "returned failure" to conflate with, so
  // the only way it could ever be reported was as a rejection — over a committed write. Everything
  // after the commit is inside the guard for that reason, not just the scheduler call.
  state.logActivityThrows = new Error('activity log unavailable')

  const result = await saveOnboarding({
    woocommerce: false, xero: true, mintsoft: false,
  })

  assert.equal(result.status, 'scheduler-failed')
  assert.ok(result.status === 'scheduler-failed')
  assert.match(result.error, /activity log unavailable/)
  assert.ok(enabled('xero'), 'the selection is stored, which is what the caller must be told')
})

// ---------------------------------------------------------------------------
// Round 8, finding 2 — the SETTINGS writer is the same writer.
//
// Round 7 cross-ported the warning to components/settings/integration-plugins-settings.tsx but not
// the classification, so that screen kept a parallel copy of the rule and still rendered a
// committed write as a failed save. The rule now has ONE implementation: saveIntegrationPluginState
// returns the same union, from the same post-commit guard, and reconciles the crontab itself
// instead of leaving the caller to do it and classify the result.
// ---------------------------------------------------------------------------

test('the SETTINGS writer reports a scheduler failure as committed, not as a refusal', async () => {
  state.cronResult = { success: false, error: 'crontab write failed: no crontab for ims' }

  const result = await savePlugins({ xero: true, mintsoft: true })

  assert.equal(result.status, 'scheduler-failed')
  assert.ok(result.status === 'scheduler-failed')
  assert.match(result.error, /crontab write failed/)
  assert.ok(enabled('xero') && enabled('mintsoft'), 'the partial write really did commit')
  assert.deepEqual(
    result.pluginState,
    // The full state read back under the lock, not the two keys this partial payload named.
    { woocommerce: false, xero: true, mintsoft: true },
  )
})

test('the SETTINGS writer treats a THROWN scheduler failure identically', async () => {
  state.cronThrows = new Error('Public app URL is not configured.')

  const result = await savePlugins({ woocommerce: true })

  assert.equal(result.status, 'scheduler-failed', 'the call must not reject over a committed write')
  assert.ok(result.status === 'scheduler-failed')
  assert.match(result.error, /Public app URL is not configured/)
  assert.ok(enabled('woocommerce'))
})

test('the SETTINGS writer reconciles the crontab ITSELF, after every key it writes', async () => {
  // The reconciliation used to be a second server round-trip made by the component, which is what
  // let the component own (and get wrong) the classification. Ordering is asserted for the same
  // reason as on the onboarding path: a scheduler call made before or inside the transaction could
  // fail over a write that had not landed, and calling THAT "committed" is the same lie mirrored.
  await savePlugins({ xero: true, mintsoft: true })

  assert.equal(state.cronCalledAfterWrites, 2, 'both keys were written before the scheduler ran')
  assert.equal(state.openTransactionsWhenCronRan, 0, 'and the transaction had ended')
  assert.deepEqual(state.revalidated, ['/settings'])
})

test('the plugin rows are materialised before they are locked — FOR UPDATE cannot lock what does not exist', async () => {
  assert.equal(store.size, 0, 'starting from a database that has never had these rows')

  await savePlugins({ xero: true })

  for (const key of INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER) {
    assert.ok(store.has(key), `${key} exists, so a bypassing writer cannot INSERT it mid-transaction`)
  }
  const insertAt = state.raw.findIndex((sql) => /INSERT INTO settings/i.test(sql))
  const lockAt = state.raw.findIndex((sql) => /FOR UPDATE/i.test(sql))
  assert.ok(insertAt >= 0 && lockAt > insertAt, 'materialise, then lock')
})

test('EVERY plugin key is locked, in one canonical order', async () => {
  // Not just the ids that happen to be in an exclusivity group today: the lock set is the whole
  // registry, and one order for one lock set is what stops two callers taking the same rows in
  // opposite orders and deadlocking.
  //
  // PR #680 (WMS connector removal): this used to assert the literal count 6. A hardcoded count is a worse test
  // than it looks — it fails when a connector is legitimately added OR removed, and it says nothing
  // about which keys those are. What matters is that the lock set is EXACTLY the registry, so that
  // is what is asserted; the non-empty check is what stops the comparison passing vacuously if both
  // sides ever became empty.
  // PR #680 (WMS connector removal) round 10: this compared the lock order to `Object.values(SETTING_KEYS)`,
  // and both are `INTEGRATION_PLUGIN_IDS.map(id => SETTING_KEYS[id])` — the SAME expression, so
  // after `.sort()` they were equal by construction and the deepEqual could fail only on a
  // duplicate id. The expectation is now re-derived from the ID list and the key RULE, which is an
  // independent spelling: a lock set that drops an id, or a key rule that changes, fails here.
  const { INTEGRATION_PLUGIN_IDS, integrationPluginSettingKey } = await import('@/lib/integration-plugin-keys')
  assert.deepEqual(
    [...INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER],
    INTEGRATION_PLUGIN_IDS.map((id) => integrationPluginSettingKey(id)).sort(),
    'every plugin key, sorted',
  )
  // And the map the writers index by must agree with it — a key in one and not the other is a row
  // written outside the lock.
  assert.deepEqual(
    [...Object.values(INTEGRATION_PLUGIN_SETTING_KEYS)].sort(),
    [...INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER],
  )
  assert.ok(INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER.length > 0, 'and the lock set is not empty')
})

test('the plugin keys have NO environment fallback — the locked row is the whole truth', async () => {
  // getSettingValue/getSettingValues answer from process.env for keys in SETTING_ENV_FALLBACKS,
  // ahead of the database. A plugin key gaining one would make getIntegrationPluginState (which
  // honours fallbacks) and the locked row read (which cannot) disagree about which connector is
  // active — and a row lock on a value nothing reads protects nothing.
  for (const key of INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER) {
    assert.equal(
      SETTING_ENV_FALLBACKS[key],
      undefined,
      `${key} must not be env-overridable: the lock can only fence a database row`,
    )
  }
})

test('the accounting resolution rule is one rule, and it walks the registry', () => {
  // WHAT THIS CAN AND CANNOT SHOW.
  //
  // With two registered connectors it could enumerate the four states and pin the PRECEDENCE. With one
  // registered connector, precedence is unobservable: `{xero: true}` and
  // `{xero: false}` are the whole state space, and any rule that answers them correctly — including a
  // hardcoded `state.xero ? 'xero' : null` — passes. That is a real limit.
  //
  // What is still worth asserting, and is asserted: the rule is TOTAL over the registry and answers
  // `null` for a state with nothing enabled, and it does so by walking `ACCOUNTING_CONNECTORS` rather
  // than naming an id — so the walk is checked against the registry's own contents instead of a
  // literal, and a registered connector joins the rule without an edit here.
  assert.ok(ACCOUNTING_CONNECTORS.length >= 1, 'the registry must not be empty, or this proves nothing')
  type AccountingSelection = Record<AccountingConnectorId, boolean>
  const allOff = Object.fromEntries(
    ACCOUNTING_CONNECTORS.map((connector) => [connector.id, false]),
  ) as AccountingSelection
  assert.equal(resolveActiveAccountingConnector(allOff), null, 'nothing enabled resolves to nothing')
  for (const connector of ACCOUNTING_CONNECTORS) {
    const onlyThis = { ...allOff, [connector.id]: true }
    assert.equal(
      resolveActiveAccountingConnector(onlyThis),
      connector.id,
      `${connector.id} must resolve to itself when it is the only one enabled`,
    )
  }
  // And the order it walks is the REGISTRY's order, not an alphabetical or hardcoded one: with every
  // connector enabled the answer must be the first registered id.
  const allOn = Object.fromEntries(
    ACCOUNTING_CONNECTORS.map((connector) => [connector.id, true]),
  ) as AccountingSelection
  assert.equal(resolveActiveAccountingConnector(allOn), ACCOUNTING_CONNECTORS[0].id)
})

// ---------------------------------------------------------------------------
// Round 9, finding 1 — the GENERIC settings writer, which the round-8 sweep declared clean.
//
// `setSetting` committed a `settings` upsert and THEN awaited `logActivity` and `revalidatePath`.
// A rejection from either escaped as a rejected server action, which fourteen screens render as a
// failed save — over a value that is in the database. And the screens that saved several keys did
// so as `Promise.all` of independent calls, so a "failed" save could leave an arbitrary committed
// subset behind.
// ---------------------------------------------------------------------------

async function setMany(values: Record<string, string>) {
  const { setSettings } = await import('@/app/actions/settings')
  return setSettings(values)
}

test('a generic settings save writes every key in ONE transaction', async () => {
  // Three ALLOWLISTED preference keys (Codex r20 HIGH #2). These used to be the backup schedule's
  // keys; that panel now saves through saveBackupScheduleSettings, because its enable switch is a
  // crontab line rather than a preference, so the generic writer refuses them.
  const result = await setMany({
    activity_log_retention_info: '30',
    activity_log_retention_warning: '90',
    activity_log_retention_error: '365',
  })

  assert.deepEqual(result, { status: 'saved' })
  assert.deepEqual(state.writes, [
    'activity_log_retention_info=30',
    'activity_log_retention_warning=90',
    'activity_log_retention_error=365',
  ])
  assert.equal(
    state.maxConcurrentTransactions,
    1,
    'one transaction for the whole save — Promise.all over independent writes could commit a subset',
  )
})

test('a generic settings save that COMMITS and then fails its post-commit step says so', async () => {
  // THE DEFECT, exactly. The write below lands; `logActivity` then throws; the old code rejected.
  state.logActivityThrows = new Error('activity log unavailable')

  // An ALLOWLISTED preference key (Codex r20 HIGH). `public_app_url` used to stand in here, and the
  // allowlist now refuses it through the generic writer — it has an owning writer, `savePublicAppUrl`,
  // which validates the URL and reconciles the crontab that embeds it. A refusal would have proved
  // nothing about the post-commit contract, which is what this test is for.
  const result = await setMany({ financial_year_start: '04-01' })

  assert.deepEqual(result, {
    status: 'post-commit-failed',
    step: 'local',
    error: 'activity log unavailable',
  })
  assert.equal(store.get('financial_year_start'), '04-01', 'and the value really is stored')
})

test('the Public App URL action refuses an invalid URL BEFORE writing anything', async () => {
  const { savePublicAppUrl } = await import('@/app/actions/settings')

  const refused = await savePublicAppUrl('ftp://nope')
  assert.equal(refused.status, 'refused')
  assert.deepEqual(state.writes, [], 'a refusal writes nothing, which is what makes it a refusal')

  // ...and a valid one commits, then reconciles the crontab as a post-commit step.
  const saved = await savePublicAppUrl('https://ims.example.com/')
  assert.deepEqual(saved, { status: 'saved' })
  assert.equal(store.get('public_app_url'), 'https://ims.example.com', 'normalised once, server-side')
  assert.ok(state.cronCalledAfterWrites >= 1, 'the crontab was reconciled AFTER the write')
})

test('the Public App URL action reports a scheduler failure as committed, not as a failed save', async () => {
  state.cronThrows = new Error('crontab write failed: no crontab for ims')
  const { savePublicAppUrl } = await import('@/app/actions/settings')

  const result = await savePublicAppUrl('https://ims.example.com')

  assert.deepEqual(result, {
    status: 'post-commit-failed',
    step: 'scheduler',
    error: 'crontab write failed: no crontab for ims',
  })
  assert.equal(store.get('public_app_url'), 'https://ims.example.com')
})

test('the scheduled-jobs action writes every job in one transaction, then reconciles once', async () => {
  const { saveCronJobSettings } = await import('@/app/actions/cron')

  const result = await saveCronJobSettings([
    { settingKey: 'wc_order_sync', enabled: true, schedule: '*/15 * * * *' },
    { settingKey: 'xero_payment_poll', enabled: false, schedule: '0 * * * *' },
  ])

  assert.deepEqual(result, { status: 'saved' })
  assert.deepEqual(state.writes, [
    'cron_wc_order_sync_enabled=true',
    'cron_wc_order_sync_schedule=*/15 * * * *',
    'cron_xero_payment_poll_enabled=false',
    'cron_xero_payment_poll_schedule=0 * * * *',
  ])
  assert.equal(state.maxConcurrentTransactions, 1)
  assert.equal(
    state.cronCalledAfterWrites,
    4,
    'the crontab is reconciled only once EVERY key has landed — a reconciliation from a partial '
      + 'write would schedule half of one operator edit',
  )
})

test('the scheduled-jobs action reports a crontab failure as committed', async () => {
  state.cronResult = { success: false, error: 'crontab write failed: no crontab for ims' }
  const { saveCronJobSettings } = await import('@/app/actions/cron')

  const result = await saveCronJobSettings([{ settingKey: 'wc_order_sync', enabled: true, schedule: '*/15 * * * *' }])

  assert.deepEqual(result, {
    status: 'post-commit-failed',
    step: 'scheduler',
    error: 'crontab write failed: no crontab for ims',
  })
  assert.equal(store.get('cron_wc_order_sync_enabled'), 'true', 'the settings really are stored')
})

// ---------------------------------------------------------------------------
// Finding 2 — the INVENTORY of plugin-key writers.
//
// The lock only binds writers that take it, and round 5 asserted that "both writers take it" by
// grepping two files for the constant's NAME. That was a spelling check over an inventory of two,
// and the inventory was wrong: the full-chain quiesce harness, two e2e fixture scripts, the e2e
// mintsoft route and the full database reset all write these rows and none of them took anything.
//
// So the inventory is DISCOVERED here rather than listed. Any file that writes settings and names a
// plugin key — or wipes the settings table wholesale — must route through the lock helper.
// ---------------------------------------------------------------------------

const REPO = process.cwd()
// `prisma` added in round 9, finding 5: prisma/seed.ts builds its own PrismaClient and writes this
// database, install.sh runs it, and it was in NEITHER guard — a `db.setting.upsert({ key:
// 'plugin_xero_enabled' })` added there would have left both scans green.
const SCANNED_ROOTS = ['app', 'lib', 'scripts', 'e2e', 'prisma']

/** Files that DEFINE the mechanism rather than use it. */
const MECHANISM_FILES = new Set([
  'lib/integration-plugin-keys.ts',
  'lib/integration-plugin-selection-lock.ts',
])

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      if (entry === 'node_modules' || entry === 'generated' || entry === '.next') continue
      sourceFiles(path, found)
      continue
    }
    if (path.endsWith('.ts') || path.endsWith('.tsx')) found.push(path)
  }
  return found
}

const NAMES_A_PLUGIN_KEY = /plugin_\w+_enabled|INTEGRATION_PLUGIN_SETTING_KEYS|INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER/
const WRITES_SETTINGS = /setting\.upsert|setting\.update|setting\.create|setting\.delete|insert into settings|update settings set|delete from settings|truncate\s+(?:table\s+)?settings/i
/** An unconditional wipe writes every plugin key without naming one. */
const WIPES_SETTINGS = /setting\.deleteMany\(\{\s*\}\)|delete from settings\s*;|truncate\s+(?:table\s+)?settings/i
const TAKES_THE_LOCK = /lockIntegrationPluginSelection|writeSettingsUnderPluginSelectionLock/

/**
 * The rule, as a function, so it can be fed a FIXTURE as well as the repository (round 9, finding
 * 5). Asserting "no offenders" over real files proves the scan found nothing; it does not prove the
 * scan can find anything. The fixture test below is what proves that.
 */
/**
 * A settings write counts only when the write ITSELF could be naming a plugin key.
 *
 * The whole-file conjunction this replaces asked two independent questions — does this file mention
 * a plugin key anywhere, and does it write settings anywhere — and answered yes to a file that does
 * both about DIFFERENT rows. app/actions/sync-exceptions.ts takes a `FOR UPDATE` READ on a plugin
 * row (to stop a disable committing underneath it) and, elsewhere, deletes its own
 * `wms_dispatch_unresolved_streak:<connector>` row. Neither writes a plugin selection, and
 * `setting.delete` matches `setting.deleteMany` by substring, so the file read as an offender.
 *
 * A window rather than a parse: these writes are Prisma call expressions spanning a few lines, and
 * the key is in the `where`/`create`/`update` clause right beside the call. WIPES_SETTINGS stays
 * whole-file — an unconditional wipe writes every plugin key without naming one.
 */
const PLUGIN_KEY_WRITE_WINDOW = 12

/**
 * Identifiers bound to a plugin key, so a write that references the CONSTANT is still seen.
 * app/api/e2e/mintsoft/route.ts declares `const PLUGIN_MINTSOFT_ENABLED_KEY = 'plugin_mintsoft_enabled'`
 * at the top of the file and writes it ~500 lines later; matching only the literal loses it, and
 * that indirection is precisely how a future writer would hide from this scan.
 */
function pluginKeyAliases(src: string): string[] {
  const names: string[] = []
  const decl = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*([^\n]+)/g
  let m: RegExpExecArray | null
  while ((m = decl.exec(src)) !== null) {
    if (NAMES_A_PLUGIN_KEY.test(m[2])) names.push(m[1])
  }
  return names
}

function writesAPluginKey(src: string): boolean {
  if (WIPES_SETTINGS.test(src)) return true
  const aliases = pluginKeyAliases(src)
  const namesAKey = (chunk: string): boolean =>
    NAMES_A_PLUGIN_KEY.test(chunk) || aliases.some((name) => new RegExp(`\\b${name}\\b`).test(chunk))
  const lines = src.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    if (!WRITES_SETTINGS.test(lines[i])) continue
    const from = Math.max(0, i - PLUGIN_KEY_WRITE_WINDOW)
    const to = Math.min(lines.length, i + PLUGIN_KEY_WRITE_WINDOW + 1)
    if (namesAKey(lines.slice(from, to).join('\n'))) return true
  }
  return false
}

export function isUnfencedPluginWriter(src: string): boolean {
  return writesAPluginKey(src) && !TAKES_THE_LOCK.test(src)
}

test('every plugin-key writer in the repo goes through the selection lock', () => {
  const offenders: string[] = []
  const covered: string[] = []

  for (const root of SCANNED_ROOTS) {
    for (const path of sourceFiles(join(REPO, root))) {
      const rel = relative(REPO, path)
      if (MECHANISM_FILES.has(rel)) continue
      const src = readFileSync(path, 'utf8')
      if (!writesAPluginKey(src)) continue
      if (TAKES_THE_LOCK.test(src)) covered.push(rel)
      else offenders.push(rel)
    }
  }

  assert.deepEqual(
    offenders.sort(),
    [],
    'these write the plugin selection rows without taking the lock — route them through '
      + `lockIntegrationPluginSelection (or, for a raw pg client, the harness helper):\n${offenders.join('\n')}`,
  )

  // Pinned, so that a writer DISAPPEARING from the inventory is as visible as one appearing. The
  // scan is only reassuring if it is actually finding things.
  assert.deepEqual(covered.sort(), [
    'app/actions/onboarding.ts',
    'app/actions/reset.ts',
    'app/actions/settings.ts',
    'app/api/e2e/mintsoft/route.ts',
    'e2e/full-chain/harness/quiesce.ts',
    'scripts/commerce-accounting-e2e-fixture.ts',
    'scripts/landed-cost-e2e-fixture.ts',
  ])
})

test('the quiesce harness takes the SAME advisory key and the SAME row locks, in the same order', () => {
  // It writes plugin_xero_enabled on the STAGE database over a raw `pg` client, so it cannot use
  // the Prisma helper — it has to reproduce the protocol. Reproducing it in the WRONG ORDER (rows
  // before the advisory lock) is the one way these can deadlock against the app, so the order is
  // asserted, not just the presence.
  const src = readFileSync(join(REPO, 'e2e/full-chain/harness/quiesce.ts'), 'utf8')
  const helper = src.slice(src.indexOf('async function writeSettingsUnderPluginSelectionLock'))
  const body = helper.slice(0, helper.indexOf('\n}\n'))

  // Anchored on the QUERY text, not on a bare `for update` — the comment above the materialising
  // insert mentions `for update`, and matching that would compare a comment's position instead.
  const advisoryAt = body.indexOf("client.query('select pg_advisory_xact_lock")
  const materialiseAt = body.search(/insert into settings/i)
  const rowLockAt = body.search(/order by key for update/i)

  assert.ok(advisoryAt > 0, 'it takes the advisory lock')
  assert.ok(body.includes('ACCOUNTING_CONNECTOR_SELECTION_LOCK_KEY'), 'the shared constant, not a copied number')
  assert.ok(materialiseAt > advisoryAt, 'materialises after taking the advisory lock')
  assert.ok(rowLockAt > materialiseAt, 'and row-locks after materialising')
  assert.ok(body.includes('INTEGRATION_PLUGIN_KEYS_IN_LOCK_ORDER'), 'over the same key set, in the same order')
  assert.ok(body.includes("client.query('begin')"), 'and all of it in one transaction — an advisory XACT lock outside one is released immediately')
})

// ---------------------------------------------------------------------------
// Round 7, finding 2 / round 8, finding 5 — the inventory above is LEXICAL, and a lexical sweep
// cannot enumerate GENERIC REPLAY. Nor, as it turned out, could the round-7 replacement enumerate
// everything that reaches this database.
//
// The scan above finds a writer by the fact that it NAMES a plugin key. The database restore route
// rewrites `settings` (plugin selection rows included) and `accounting_sync_logs` without naming
// either, because it replays whatever SQL the backup contains — so it was invisible to a sweep of
// two files, then to a sweep of four roots, and it was never going to be found by asking for the
// string `plugin_`.
//
// It is also the one path that could DEADLOCK against the orphan cancel: the cancel takes the
// advisory lock and then the plugin `settings` rows, while a restore whose dump reaches
// `accounting_sync_logs` before `settings` takes them the other way round — and PostgreSQL resolves
// that by aborting one of the two.
//
// ROUND 7 ASKED: "what executes SQL it did not author?", and looked for a database CLI spawned from
// a .ts file under four roots. That question encoded a guess about the FORM a writer takes, and the
// guess was wrong twice over:
//
//   * MIGRATION RUNNERS. `prisma migrate deploy` applies repo-authored SQL that is never seen by
//     any TypeScript scan, and three migrations in this repo already write `settings` rows. It runs
//     from .sh files, which the walker did not even open.
//   * SHELL EXECUTION PATHS. install.sh, update.sh, deploy.sh and provision-ims-tenant.sh
//     all reach this database — as psql, pg_dump or a migration runner — and every one of them was
//     invisible for the same reason: the file walker collected `.ts`/`.tsx` only.
//
// So the walker here opens `.mjs`, `.cjs`, `.js` and `.sh` as well, adds `prisma/`, and the
// question is broadened to: WHAT CAN REACH THIS DATABASE OTHER THAN THROUGH THE APP'S OWN
// TRANSACTIONS? Every discovered path is classified, and a new one fails this test until it is
// classified deliberately.
//
// WHAT THIS STILL CANNOT SEE — stated, because two inventories in a row implied a completeness a
// source scan cannot deliver:
//
//   1. Anything outside this repository. An operator at a `psql` prompt, a host crontab entry, an
//      ops runbook, a pgAdmin session, a second IMS instance or a replica promotion all write this
//      database and appear in no file here. The advisory lock binds only writers that take it, and
//      none of those do.
//   2. Indirection a regex cannot follow: a command name held in a variable or read from the
//      environment, a `npm run` script name that resolves to a database task, a helper inside
//      node_modules, a `sh -c` string built at runtime.
//   3. The database's own side: triggers, rules, extensions, and Prisma's engine itself.
//   4. WHAT a classified path actually executes. `migration-runner` says a file applies migration
//      SQL, not that the SQL is safe; the plugin-key assertion below is what covers that, and it
//      only covers migrations that live in this repo.
//   5. STANDALONE CLIENTS IN `e2e/`. `CONSTRUCTS_A_DATABASE_CLIENT` is applied to `app`, `lib`,
//      `prisma` and — since o3d-zzgp r7 — `scripts`, whose self-built clients are classified one
//      by one in DATABASE_EXECUTION_PATHS below. The count is deliberately not written here: r8 said
//      "fifteen" beside sixteen entries (review L10), and a number in a comment is a claim nothing
//      checks — the map, which the test pins in both directions, is the count. `e2e/` is still NOT a client-construction root: its harness
//      files that build their own client are found only if they also shell a database tool. What
//      covers them is the lexical plugin-key writer scan above, whose roots include `e2e` — so an
//      unfenced plugin write there fails that test instead of this one. The two scans are
//      complementary, and neither is complete alone. (Until r8 this item still said `scripts/`
//      was excluded as "churn without a guarantee", while the code below classified it — a stale
//      limitation beside its own correction, review M-4.)
//
// These are limits of a source scan, not gaps to be closed by a better regex. The list below is a
// floor — "at least these" — never a ceiling.
// ---------------------------------------------------------------------------

/** A database CLI invoked as a child process, or named in a shell script. */
const RUNS_A_DATABASE_CLI = /\(\s*['"`](psql|pg_restore|pg_dump)['"`]\s*,/
/** Server-side bulk ingestion of an external file straight into the database. */
const COPIES_EXTERNAL_DATA = /COPY[\s\S]{0,60}FROM\s+(?:STDIN|PROGRAM)/i
/** A migration runner: applies (or inspects) SQL that no TypeScript scan will ever open. */
const RUNS_A_MIGRATION_RUNNER = /\bprisma\s+(?:migrate|db)\b|['"`]prisma['"`]\s*,\s*['"`](?:migrate|db)['"`]|@prisma\/migrate/
/** A shell-out path that can reach the database at all — the whole class round 7 could not open. */
const SHELLS_A_DATABASE_TOOL = /\b(?:psql|pg_dump|pg_restore|pg_isready)\b/
/** SQL assembled at runtime rather than written as a tagged template. */
const RUNS_RUNTIME_ASSEMBLED_SQL = /\$(?:execute|query)RawUnsafe/
/**
 * A file that builds its OWN database client instead of importing `lib/db` (round 9, finding 5).
 *
 * This is the question round 8 still did not ask. It asked what SHELLS OUT to a database tool, so
 * `prisma/seed.ts` — which constructs a PrismaClient, writes this database, and is run by
 * `install.sh` — appeared in no inventory at all. A repository writer does not have to spawn
 * anything to be a writer.
 */
// `createSessionAdvisoryLock(Client|Pool)(` builds a pg client or pool too, through the session-lock factory (lib/db/session-lock-pool.ts): a file that
// calls it opens its own session to this database exactly as `new pg.Client(` does, and was invisible to this scan until #1128 R2 LOW-B.
const CONSTRUCTS_A_DATABASE_CLIENT = /new\s+PrismaClient\s*\(|new\s+(?:pg\.)?(?:Client|Pool)\s*\(|\bcreateSessionAdvisoryLock(?:Client|Pool)\s*\(/
/**
 * Roots where constructing a client is itself notable — the shipped app, the seed, and `scripts`.
 *
 * `scripts` WAS MISSING (o3d-zzgp r7, independent review MEDIUM-4). Until then every `scripts/`
 * path in this inventory reached a database by shelling `psql`/`pg_dump`/`prisma migrate`, so the
 * other detectors found them all and the omission cost nothing. scripts/stamp-scratch-database.ts
 * is the first whose ONLY database reach is a self-built `new pg.Client` — and the thing that
 * actually discovered it was the phrase "prisma migrate deploy" in its own docblock, which is to
 * say: prose. A functionally identical script whose comments happened to name nothing would have
 * been invisible to a test titled "every path that can reach this database outside the app's
 * transactions is classified".
 */
const CLIENT_CONSTRUCTION_ROOTS = ['app', 'lib', 'prisma', 'scripts']

const EXECUTION_ROOTS = ['app', 'lib', 'scripts', 'e2e', 'prisma']
const EXECUTABLE_FILE = /\.(?:ts|tsx|mjs|cjs|js|sh)$/

function executableFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      // `migrations` holds .sql, which is inventoried separately below.
      if (['node_modules', 'generated', '.next', 'migrations'].includes(entry)) continue
      executableFiles(path, found)
      continue
    }
    if (EXECUTABLE_FILE.test(path)) found.push(path)
  }
  return found
}

/**
 * Every discovered path, and what it is.
 *
 *   'replays-external-sql'  — executes statements whose CONTENT comes from outside the repo (a
 *                             backup file, an upload, a dump). MUST take the selection lock.
 *   'dump-only'             — produces a dump and writes nothing to this database.
 *   'inline-sql-cli'        — shells a CLI with statements authored in the file itself. Not generic
 *                             replay: any plugin-key write there NAMES the key, so the lexical
 *                             inventory above already covers it. These are e2e drivers against the
 *                             stage database.
 *   'migration-runner'      — applies repo-authored migration SQL through `prisma migrate deploy`.
 *                             It does NOT take the selection lock and cannot be made to; what keeps
 *                             it safe is that no migration writes a plugin key, asserted below.
 *                             Deploy-time only, with the app being restarted around it.
 *   'schema-diff-only'      — invokes the migration CLI in a read-only mode (`migrate diff`).
 *   'provisioning-cli'      — psql as a database SUPERUSER, creating roles/databases before this
 *                             app's schema exists. Nothing to serialize against.
 *   'runtime-assembled-sql' — Prisma `$executeRawUnsafe`/`$queryRawUnsafe`: the STATEMENT is built
 *                             in the file (identifier interpolation), not supplied from outside, so
 *                             a plugin-key write there names the key and the lexical inventory
 *                             covers it. Listed because "unsafe" is where external content would
 *                             enter if it ever did.
 *   'validates-external-sql'— READS a dump and decides whether it may be replayed. Executes nothing
 *                             against the database; appears here only because it names the tools.
 *   'app-database-client'   — the application's own pooled client. Everything routed through it is
 *                             covered by the lexical inventory above.
 *   'pinned-lock-session'   — builds a small dedicated `pg` pool/client to hold ONE advisory lock on
 *                             a connection Prisma will not reassign. Takes a lock; writes nothing.
 *   'compatibility-probe'   — opens a short-lived client purely to ASK the server about itself, and
 *                             runs no statement that touches an application table. o3d-2k5r r19's
 *                             startup-option probe is the only one: two `SELECT`s (`pg_database`,
 *                             and a `SHOW` of a custom GUC it set on its own session) whose answers
 *                             decide whether a non-ASCII schema name can be pinned at all. It takes
 *                             no lock and needs none — it writes nothing, anywhere, ever.
 *   'names-the-tools-only'  — touches NO database at all, in any mode. It appears in this inventory
 *                             because its own prose names `psql` / `prisma migrate` — which is the
 *                             deliberately generous half of this scan working as intended, and is
 *                             why the inventory is a classification rather than a filter.
 *   'deploy-connection-fence'— connects during a deploy cutover and changes DATABASE-LEVEL
 *                             privileges only: REVOKE/GRANT CONNECT, plus pg_terminate_backend.
 *                             It writes no row in any table, so it cannot move a plugin key.
 *
 *   'deploy-read-only-probe'— connects during a deploy cutover and only READS. It takes no lock and
 *                             needs none: it runs in the window scripts/deploy.sh opens by stopping
 *                             every writer, and its whole job is to describe that window
 *                             (pg_stat_activity) or to check what the migration just did. It writes
 *                             nothing, so it cannot move a plugin key. o3d-2sm1.1.
 *   'protocol-handshake-only'— opens a connection to this database and reads the FIRST message the
 *                             server sends: the authentication request, which names the pg_hba
 *                             method the server matched. It then drops the socket. It sends no
 *                             password, so the connection NEVER REACHES THE AUTHENTICATED STATE; a
 *                             PostgreSQL backend accepts no query before that point, so this path
 *                             cannot read a row, let alone write one. It is discovered here because
 *                             its prose names `psql` while explaining which connection it has to
 *                             match. o3d-2sm1.5 r41.
 *   'operator-run-write'    — a script a HUMAN runs: an e2e/repro fixture, a one-off repair, an
 *                             instance provisioning step. It writes application rows through its own
 *                             client and takes no selection lock; it cannot be made to, and nothing
 *                             it does is concurrent with the app in the cases it exists for. What
 *                             keeps it safe for THIS test's property is the lexical plugin-key
 *                             inventory above, whose SCANNED_ROOTS already include `scripts`: a
 *                             plugin-key write in any of these NAMES the key and is caught there.
 *                             All of these arrived in the inventory at o3d-zzgp r7, when `scripts`
 *                             was added to CLIENT_CONSTRUCTION_ROOTS — they were invisible before
 *                             only because their prose happens not to name psql/pg_dump/prisma.
 *   'operator-run-read'     — the same kind of script, but it only SELECTs: it builds a client to
 *                             ask this database a question and writes nothing anywhere in it. (Two
 *                             of them write to XERO, over HTTP; none writes a row here.)
 *   'rolled-back-constraint-probe'
 *                           — scripts/check-stock-quantity-constraints.mjs, run by
 *                             `npm run validate:db`. It opens ONE transaction, inserts a valid
 *                             products row and a valid warehouses row as fixtures, then tries
 *                             deliberately invalid rows inside savepoints to prove the database's
 *                             own CHECK constraints reject them. Everything it writes lives only
 *                             inside that transaction: the final ROLLBACK discards it, and on the
 *                             assertion-failure path that ROLLBACK never runs — the backend then
 *                             aborts the open transaction when the connection closes, which also
 *                             discards it. So nothing it writes is ever DURABLE; it is not true
 *                             that nothing survives the statement that wrote it (review L-9).
 *   'scratch-database-stamp'— connects to a database that is NOT this application's and writes ONE
 *                             DATABASE-LEVEL comment (`COMMENT ON DATABASE … IS '<marker>'`), which
 *                             is how the DB-backed concurrency tier is told a database was created
 *                             to be destroyed. Its only WRITE is that comment; it does READ every
 *                             table in the database (the data probe), which is why it runs with
 *                             row_security=off AND search_path=pg_catalog with every operator/cast
 *                             pg_catalog-qualified (r11 HIGH-1, CVE-2018-1058), and its writer
 *                             re-reads the identity and re-checks inside a read-only savepoint —
 *                             r9's writer, reading a planted table whose row-level policy called a
 *                             function, executed that function and let it create a table (o3d-zzgp
 *                             r10, review MEDIUM-1; r9 said here that it "touches no schema, table
 *                             or row anywhere", which was false). It writes no
 *                             application table, so it cannot move a plugin key. It must be GIVEN the database name as an
 *                             argument, which must equal `current_database()`, and it refuses a
 *                             database that HOLDS APPLICATION DATA, is a replica, a template, a
 *                             subscription target, already carries another comment, or is named in
 *                             the belt. It does NOT refuse every "real-looking name" — a tenant
 *                             database is `ims_<slug>`, which no name rule separates from CI's
 *                             `ims_ci`; the data check and the argument are what cover that (o3d-zzgp
 *                             r7, review HIGH-1/LOW-2). Never runs in production: CI's
 *                             CI's database jobs and a developer setting up a scratch database are
 *                             its only callers.
 *   'lane-email-outbox-client'
 *                           — builds a Prisma client for ONE connection string and hands its
 *                             delegates to `processPendingEmailOutbox` as a harness client
 *                             (o3d-alnk r24). It is discovered here because it constructs a client;
 *                             what it constructs it for is a TEST LANE's own database. It exists
 *                             because the previous shape let a caller pair a claim about the
 *                             destination with PRODUCTION delegates, so the delegates are now built
 *                             from the same string that was named, in one call, with no second
 *                             argument to get wrong.
 *                             WHAT KEEPS IT OFF THIS DATABASE IS TWO THINGS, and only the second is
 *                             a guarantee (r26): it refuses a URL that resolves to the database
 *                             `DATABASE_URL` configures, and — the real one — its only caller is
 *                             `tests/helpers/throwaway-database.ts`, which hands out only a database
 *                             this process watched its own CREATE complete for. Rounds 22-24 had a
 *                             server-side attestation here instead; r25 showed it did not bind the
 *                             pool that followed and was bypassable through the in-memory arm, and
 *                             it was withdrawn.
 *                             No application code path calls it (its imports are dynamic and its
 *                             only callers are under tests/), it writes only what
 *                             `processPendingEmailOutbox` writes, and it holds no plugin key.
 *   'throwaway-cluster-rehearsal'
 *                           — scripts/rehearse-first-install.ts. It does NOT connect to this
 *                             application's database: it runs `initdb` into a fresh directory, starts a
 *                             cluster of its own on a private loopback port with its own superuser
 *                             role and a random password, runs migrate/seed/provision against THAT,
 *                             dumps and restores it into a second database of the same cluster, and
 *                             removes the lot in a `finally`. What keeps it off every other database
 *                             is `assertThrowawayDatabaseUrl` (host, port, role and database must be
 *                             the rehearsal's own), applied before every child process is spawned and
 *                             every connection opened, over a WHITELISTED child environment that never
 *                             carries an inherited DATABASE_URL, PG* variable or connector credential.
 *                             It writes no plugin key (the lexical inventory above scans `scripts`).
 *   'seed'                  — a standalone client that WRITES this database, run from install.sh.
 *                             It takes no lock and cannot practically be made to (it runs before the
 *                             app is up); what keeps it safe is that it must not write a plugin key,
 *                             which is now asserted by the writer scan above — `prisma` was added to
 *                             SCANNED_ROOTS for exactly this file.
 */
const DATABASE_EXECUTION_PATHS: Record<string,
  | 'replays-external-sql'
  | 'dump-only'
  | 'inline-sql-cli'
  | 'migration-runner'
  | 'schema-diff-only'
  | 'provisioning-cli'
  | 'runtime-assembled-sql'
  | 'validates-external-sql'
  | 'names-the-tools-only'
  | 'app-database-client'
  | 'pinned-lock-session'
  | 'deploy-read-only-probe'
  | 'deploy-connection-fence'
  | 'protocol-handshake-only'
  | 'compatibility-probe'
  | 'operator-run-write'
  | 'operator-run-read'
  | 'rolled-back-constraint-probe'
  | 'scratch-database-stamp'
  | 'lane-email-outbox-client'
  | 'seed'
  | 'throwaway-cluster-rehearsal'
> = {
  // Also builds the restore selection-lock client through the session-lock factory (createSessionAdvisoryLockClient, #1128 R2 LOW-B); it is classified
  // by the stronger of the two things it does: it replays an external SQL dump into this database.
  'app/api/backup/restore/route.ts': 'replays-external-sql',
  'app/api/backup/create/route.ts': 'dump-only',
  'app/api/cron/backup/route.ts': 'dump-only',
  'e2e/helpers.ts': 'inline-sql-cli',
  'e2e/goods-in.spec.ts': 'inline-sql-cli',
  'e2e/supplier-returns.spec.ts': 'inline-sql-cli',
  'e2e/po-short-closing.spec.ts': 'inline-sql-cli',
  'e2e/product-editor.spec.ts': 'inline-sql-cli',
  'e2e/product-translations.spec.ts': 'inline-sql-cli',
  'e2e/onboarding.spec.ts': 'inline-sql-cli',
  'e2e/stock-position-filters.spec.ts': 'inline-sql-cli',
  'e2e/woocommerce-existing-product.spec.ts': 'inline-sql-cli',
  'e2e/woocommerce-product-types.spec.ts': 'inline-sql-cli',
  'e2e/woocommerce.spec.ts': 'inline-sql-cli',
  'e2e/woocommerce-xero-bundle-refund.spec.ts': 'inline-sql-cli',
  'lib/backup-manifest.ts': 'runtime-assembled-sql',
  'lib/cost-layers.ts': 'runtime-assembled-sql',
  // The direct-create marker deferral (o3d-z82a r4). Raw because `SET LOCAL statement_timeout`
  // takes no bind parameters; the interpolated value is a numeric module constant, and the UPDATE
  // itself is parameterised. It touches only `activity_logs` marker rows — never `settings`, so it
  // cannot move a plugin key — and runs in its own transaction rather than the sweep's.
  'lib/fulfillment/pre-fulfilment-reallocation.ts': 'runtime-assembled-sql',
  // The read-sync alarm bounds its claim transaction with a constant `SET LOCAL statement_timeout`; it names no plugin key.
  'lib/ops/read-sync-liveness-alarm.ts': 'runtime-assembled-sql',
  'lib/db/savepoint.ts': 'runtime-assembled-sql',
  // The CRM identity report (o3d-t6lg8): its only raw statement is the constant `SET TRANSACTION READ ONLY`; it reads and writes no plugin key.
  'lib/domain/crm/identity-report.ts': 'runtime-assembled-sql',
  // The clean-up of translated shop categories: one SELECT count(*) per foreign key that points at a category. The table and column names come from
  // the database's own catalogue, the id is a bind parameter. It only reads `settings`, so it cannot move a plugin key.
  'lib/connectors/woocommerce/sync/translated-category-cleanup.ts': 'runtime-assembled-sql',
  'lib/domain/erasure/reconcile-free-text.ts': 'runtime-assembled-sql', // table and column names come from a constant list; it writes no plugin key
  'lib/domain/product-master/taxonomy/common.ts': 'runtime-assembled-sql', // row locks: the table and lock mode come from a closed type, the ids are a parameter; it writes nothing
  'lib/domain/product-master/taxonomy/terms.ts': 'runtime-assembled-sql', // a slug lookup: the table and language come from closed lists, the values are parameters; it writes nothing
  // o3d-zjsb5.9 r13. The duplicate-recipe repair's logic, discovered here because `readServerIdentity`
  // issues raw SELECTs. Read to classify: it constructs NO client of its own -- every statement runs on
  // the transaction client the caller passes, which is the app's own pooled client. Its SQL is CONSTANT
  // with no interpolation (`current_database()`, `inet_server_addr()`, `inet_server_port()`,
  // `pg_control_system()`, and `pg_advisory_xact_lock` with the key as a bind parameter), and the
  // identity reads are read-only. Its only writes go through Prisma: `boms.active` for one id and one
  // `activity_logs` row. It cannot touch `settings`, so it cannot move a plugin key.
  'lib/products/bom-recipe-repair.ts': 'runtime-assembled-sql',
  // The reconciliation pack's one-snapshot client: a REPEATABLE READ transaction set READ ONLY, bound as the application's db for
  // the invariant run only (operator command `npm run reconcile:pack`); the server refuses any write through it.
  'lib/reconciliation-pack/invariant-snapshot.ts': 'operator-run-read',
  // Reconciliation pack basis. `withReadOnlySnapshot` issues `SET TRANSACTION READ ONLY`, `SET LOCAL statement_timeout =
  // <whole number>` and one constant SELECT of three `current_setting` values on the transaction client it opens itself
  // from the app's pooled client. It is READ ONLY by construction (the mode is read back, and nothing runs if it did
  // not take), so it cannot write `settings` and cannot move a plugin key.
  'lib/reconciliation-pack/read-tx.ts': 'runtime-assembled-sql',
  // The VAT difference report (`npm run vat:diff`, Settings > Tax). Its transaction runs the constant `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`
  // first and `SHOW transaction_read_only` (nothing is read unless it says on); the database refuses any write in it, so it cannot write `settings`
  // and cannot move a plugin key. Its own pg connection only reads the stored storefront credentials (reconciliation-pack/woo-credentials.ts).
  'lib/tax/vat-difference-run.ts': 'runtime-assembled-sql',
  'scripts/landed-cost-e2e-fixture.ts': 'runtime-assembled-sql',
  'scripts/check-prisma-drift.mjs': 'schema-diff-only',
  // o3d-o8cp's documented-vs-read guard. It opens .env.example, CLAUDE.md, docs/ and the repo's
  // TypeScript, and executes nothing anywhere; it is discovered here purely because its header
  // explains that a PRIOR guard in this repo fired on `psql` and `prisma migrate` picked out of doc
  // comments. Rewording that sentence to dodge this scan would delete the lesson to satisfy the
  // detector, so it is classified instead.
  'scripts/check-documented-env-vars.mjs': 'names-the-tools-only',
  // o3d-272i r4's shopping_sync_logs row-family guard. It reads the TypeScript AST and the
  // migration .sql text and executes nothing anywhere. It is discovered here because it EXPLAINS
  // that reading only template literals identified its subject by node kind — and that
  // `$queryRawUnsafe` / `$executeRawUnsafe`, which take a plain string, are what one pair of quotes
  // buys — so it names the two methods in prose. Naming them is the whole point of the sentence;
  // rewording it to dodge this scan would delete the reason the guard reads plain strings at all.
  'scripts/check-wc-sync-row-predicates.mjs': 'names-the-tools-only',
  // o3d-2sm1.1's two cutover probes. `check-db-writers.mjs` reads pg_stat_activity to prove the
  // predecessor is STOPPED before a migration is applied; `run-migration-verifications.mjs` runs
  // the read-only checks a migration declares in its own verify.sql, after the schema has moved and
  // before the new build is started. Both are found by this scan because their prose names `psql`
  // and `prisma migrate deploy` — neither executes either tool, and neither writes anything.
  'scripts/check-db-writers.mjs': 'deploy-read-only-probe',
  // The first-load apply runner's quiesce rail reads pg_stat_activity (on the app's own pooled client) to prove no other client session is connected before it loads anything. A READ: it writes nothing
  // and cannot move a plugin key; the rest of that file only reads configuration (tax rates, warehouses, FX).
  'lib/first-load/apply/db/rails.ts': 'deploy-read-only-probe',
  // The first-load apply command and its verification. None of them names a plugin key or touches the connector selection:
  //   * cli.ts and report.ts: pure; their prose names pg_dump / pg_restore (the restore point the command takes). They execute nothing.
  //   * db/verify.ts: reads exact table counts and invariants through the app's own client, and writes ONE thing, the census baseline fact on the runner's own run record (first_load_apply_runs).
  //   * scripts/first-load-apply.ts: the operator-run command. It loads the first-load files through the importers (as a system actor, with every connector effect suppressed), takes a pg_dump restore point and
  //     writes the run record; it is run with the application stopped.
  //   * scripts/lib/first-load-rehearse.ts: connects to the TARGET only over a read-only connection (counts) and through pg_dump; everything it writes goes to a throwaway cluster it initialises itself.
  'lib/first-load/apply/cli.ts': 'names-the-tools-only',
  'lib/first-load/apply/report.ts': 'names-the-tools-only',
  'lib/first-load/apply/db/verify.ts': 'operator-run-write',
  'scripts/first-load-apply.ts': 'operator-run-write',
  // The first-load fx_rates export: the operator-run command that reads fx_rates, the base currency and the server identity in ONE `BEGIN READ ONLY` transaction on a connection opened default_transaction_read_only=on, and writes two files. It writes nothing to the database.
  'scripts/first-load-export-fx-rates.ts': 'operator-run-read',
  // The ECB history backfill: an operator-run command that writes fx_rates (source ecb-history) in ONE transaction under the exclusive FX table lock, behind the env-file, --expect-db and --expect-system-id confirmation.
  'scripts/fx-backfill-ecb.ts': 'operator-run-write',
  'scripts/lib/first-load-rehearse.ts': 'operator-run-read',
  'scripts/run-migration-verifications.mjs': 'deploy-read-only-probe',
  // o3d-2sm1.5's post-migration ownership assertion. It runs one SELECT over pg_class and asks
  // has_table_privilege / has_sequence_privilege / has_schema_privilege ABOUT THE APPLICATION ROLE
  // — the one question the drift check, the verification hook and pg_dump cannot ask, because they
  // all run on the admin connection that OWNS whatever the migration just created. It writes
  // nothing; it is found by this scan because its prose names `prisma migrate deploy` while
  // explaining which step left the objects unusable.
  'scripts/check-app-db-object-access.mjs': 'deploy-read-only-probe',
  // o3d-2sm1.2's cutover fence, and the ONLY entry here that writes to this database
  // outside the application. It writes no rows at all: its statements are REVOKE and
  // GRANT CONNECT on the database itself, taken for the length of a migration window
  // and released on every exit path. It cannot touch `settings`, so it cannot move a
  // plugin key; what it can do — and what this classification is here to keep visible
  // — is leave the application unable to connect if a release is ever dropped.
  'scripts/fence-db-connections.mjs': 'deploy-connection-fence',
  // update.sh's advisory UTF8 check: one SELECT of the current database's encoding, never a write.
  'scripts/db-encoding-check.mjs': 'deploy-read-only-probe',
  // o3d-2sm1.5 r41's matched-method reader. install.sh runs it before a credential rotation, and
  // before the reconciliation of an interrupted one, to establish which pg_hba method the server
  // matched for the application role on a given endpoint — because a `radius` or `ldap` rule
  // discriminates between passwords while checking a credential ALTER ROLE cannot change. It is the
  // one entry here that opens a connection it deliberately never completes.
  'scripts/lib/pg-auth-request.mjs': 'protocol-handshake-only',
  // o3d-noka. The cutover namespace library, found by this scan for exactly the reason
  // db-fence-protected.sh below it is: open_root_owned_ancestry()'s prose names `pg_dump` while
  // explaining WHAT the ancestry rule protects — the whole-database dump scripts/update.sh takes at
  // the migration step, its publication and its prune. This file opens no connection and executes
  // no SQL; the dump itself is a statement in scripts/update.sh. Rewording the explanation to dodge
  // the detector would delete the reason the gate exists.
  'scripts/lib/cutover-namespace.sh': 'names-the-tools-only',
  // o3d-secops r32. The shared library the three cutover entrypoints drive the connection fence
  // through. It EXECUTES no SQL of its own and opens no connection: every statement this subsystem
  // issues is in scripts/fence-db-connections.mjs, classified above, and this file only decides
  // WHICH bytes of it may run, publishes the authority record and reads back the verdicts. It is
  // found by this scan because its prose names `prisma migrate deploy`, `pg_dump` and
  // `pg_stat_activity` while explaining what the migration window binds itself to. Rewording that
  // to dodge the detector would delete the explanation to satisfy it.
  'scripts/lib/db-fence-protected.sh': 'names-the-tools-only',
  // o3d-2k5r r6 / o3d-1izw. Found for the same reason: its REFUSAL TEXT names `prisma migrate
  // deploy`, because a refusal whose remedy is "apply the migration" is one nobody can act on. The
  // module executes nothing — it takes a reader function and compares enum labels — and the one
  // production reader is a parameterised `SELECT` over `pg_catalog` living in order-push-sweep.ts,
  // through the app's own client. Rewording the remedy to dodge this scan would delete the only
  // useful part of the message.
  'lib/domain/wms/push-state-schema-gate.ts': 'names-the-tools-only',
  // o3d-1q28. The disposable-database stamp, defined once so `lib/activity-log-cleanup.ts` and
  // `tests/concurrency/scratch-database-guard.ts` read the same sentence. It is two constants and a
  // template literal: no client, no statement, no shell. It appears here only because its prose
  // explains that `pg_dump -C` and `pg_dumpall` carry a database comment into a restore, which is
  // the reason the database's own name is inside the marker — the generous half of this scan working
  // as intended.
  'lib/disposable-database-marker.ts': 'names-the-tools-only',
  // o3d-2k5r r7 / o3d-1izw. The schema gate's production reader. `$queryRawUnsafe` because the ONE
  // catalogue statement is shared verbatim with the deploy check and the production preflight — a
  // per-gate `$queryRaw` template would be three statements again, which is exactly the common-mode
  // drift that let all three ask the wrong question. The statement is a module constant in
  // lib/domain/wms/push-state-enum-query.mjs with no interpolation at all; the table and column are
  // bind parameters, it is a SELECT over pg_catalog, and it runs on the app's own pooled client.
  'lib/domain/wms/order-push-sweep.ts': 'runtime-assembled-sql',
  // o3d-1izw. A read-only deploy gate: it opens its own `pg` client (deploy.sh runs it before the
  // app is up, so there is no app client to borrow) and issues ONE parameterised SELECT over
  // pg_catalog, anchored at the column it is vouching for. It writes nothing anywhere, and it names `prisma migrate deploy` for the same reason
  // the module above does. Runs only on `deploy.sh --skip-migrate`, the delivery path that applies
  // and validates nothing.
  'scripts/check-wms-push-state-enum.mjs': 'names-the-tools-only',
  // A read-only deploy preflight, like the gate above: it opens its own `pg` client (deploy.sh asks it in the validate phase, before anything is stopped) and
  // issues ONE constant SELECT of the codes of the warehouses flagged as the default return warehouse. It writes nothing; it names `prisma migrate` only in its advice.
  'scripts/check-default-return-warehouse.mjs': 'names-the-tools-only',
  'scripts/deploy.sh': 'migration-runner',
  'scripts/install.sh': 'migration-runner',
  'scripts/prisma-dev-db.sh': 'migration-runner',
  'scripts/update.sh': 'migration-runner',
  'scripts/provision-ims-tenant.sh': 'provisioning-cli',
  // Round 9, finding 5 — discovered by asking "what builds its own database client?", which is the
  // question the round-8 inventory did not ask.
  'lib/backup/restore-sql-guard.ts': 'validates-external-sql',
  'lib/db/index.ts': 'app-database-client',
  // o3d-2k5r r19. Discovered here because `establishStartupOptionByteSafety()` builds its own `pg`
  // client — deliberately, since the question it answers ("does THIS server's tokenizer carry these
  // bytes?") has to be asked before the application's own connection config can be composed at all.
  // Both connections are SANITISED (the URL with `?options=` and `?schema=` removed and no
  // `options` beside it), it runs two reads and no write, and it touches no application table.
  'lib/db/database-url-schema.mjs': 'compatibility-probe',
  // o3d-2k5r r25 / o3d-a5zz. THE factory the three lock pools and the restore lock client now build
  // through, so the proof that a session-lock connection reaches the backend directly is a property
  // of one function rather than of four call sites. It constructs a `pg` Pool/Client and issues no
  // statement of its own: the one query the connection makes before it is handed out is the peer
  // read in `database-url-schema.mjs`, over `pg_stat_activity` for its own pid.
  'lib/db/session-lock-pool.ts': 'pinned-lock-session',
  'lib/db/pinned-advisory-lock.ts': 'pinned-lock-session',
  'lib/connectors/xero/payment-write-lock.ts': 'pinned-lock-session',
  'lib/domain/wms/dispatch-sweep-lock.ts': 'pinned-lock-session',
  // Found once the scan saw factory callers (#1128 R2 LOW-B). Both hold ONE session advisory lock on a factory pool and run nothing on it but
  // pg_advisory_lock / pg_try_advisory_lock, pg_advisory_unlock and SET / RESET lock_timeout: the work they guard runs on the app's own client.
  'lib/connectors/woocommerce/sync/first-import-lock.ts': 'pinned-lock-session',
  'lib/connectors/woocommerce/sync/erasure-sweep-lease.ts': 'pinned-lock-session',
  // The first-load WMS archive's session (#1128 R2 LOW-B): its only caller is the operator-run command scripts/first-load-mintsoft-archive.ts (through
  // scripts/lib/first-load-archive-open-target.ts), so it is classified for what the command does on it. --execute takes the run lock, reads the server
  // identity, the switch, the products' lifecycle and the newest bridge-units-masked attestation in ONE READ ONLY transaction (behind the env-file,
  // --expect-db and --expect-system-id confirmation), reads the switch again before each write, then INSERTs one activity_logs row per attempt and per
  // verified or failed write, each in its own transaction. It writes no settings row, so it cannot move a plugin key. The dry run opens no connection.
  'lib/db/first-load-archive-target.ts': 'operator-run-write',
  'lib/ops/production-preflight.ts': 'pinned-lock-session',
  // The readiness gate's operator text (docs source) names `prisma migrate status` and `prisma migrate diff` while
  // saying what the gate runs INSTEAD of validate:db. It executes nothing: the commands are run by the three
  // `npm run db:*` children of lib/ops/readiness-gate-collect.ts, which this scan does not flag, and the one query the
  // gate issues itself is a parameterised SELECT over pg_constraint through the app's own client.
  'lib/ops/readiness-gate-constants.ts': 'names-the-tools-only',
  // Discovered when `scripts` joined CLIENT_CONSTRUCTION_ROOTS (o3d-zzgp r7, review MEDIUM-4).
  // Each was read to decide which of the three it is, not guessed from its name.
  'scripts/audit-xero-live-contamination.ts': 'operator-run-read',
  'scripts/check-stock-quantity-constraints.mjs': 'rolled-back-constraint-probe',
  'scripts/cogs-e2e-fixture.ts': 'operator-run-write',
  // Runs `prisma migrate deploy` only INSIDE a throwaway migrate-image container against a postgres:17
  // container it starts and removes itself; it never connects to any database of this installation.
  'scripts/container-smoke.sh': 'names-the-tools-only',
  'scripts/copy-tax-rates.ts': 'operator-run-write',
  'scripts/csv-import-e2e-fixture.ts': 'operator-run-write',
  // o3d-zjsb5.9 r10. THE duplicate-recipe repair an operator runs when an import is refused because a
  // second ACTIVE Bom holds recipe lines for the same product. Classified for what it DOES, read
  // rather than inferred from its name: it opens the app's pooled client and WRITES APPLICATION ROWS
  // OUTSIDE ANY REQUEST — `boms.active` for one id, plus one `activity_logs` row — inside a single
  // transaction. That is the honest label; it is an operator-run write, not a probe and not read-only.
  //
  // WHAT IT MAY WRITE, and what it must REFUSE: it deactivates ONE `Bom` by id and never deletes a
  // `BomItem` (completed production orders are valued through `order.bom.items`). It refuses, writing
  // nothing, when that Bom is a product's CLAIMED recipe, or is the LAST active recipe of any other
  // BOM-typed parent — either would make that product silently unplannable, which is the o3d-zjsb5.29
  // defect the refusal it serves exists to prevent. The refusals are the load-bearing part and each is
  // pinned by a mutation in tests/concurrency/bom-recipe-import.concurrent.test.ts.
  //
  // CAN IT HIT A LIVE DATABASE BY ACCIDENT? It can be POINTED at one — that is its purpose — so the
  // target is DECLARED AND CHECKED rather than merely announced. Before writing it prints the server's
  // own `current_database()`, host, port and user, and whether the database carries the
  // disposable-scratch stamp; it reports the SERVER'S answer rather than echoing `DATABASE_URL`, because
  // the URL is the thing that lies (a socket-form URL losing its `?host=` retargets the shared cluster).
  //
  // WHAT THE IDENTITY CHECK PROVES, AND WHAT IT CANNOT (round 13): the composite is
  // `current_database()` + `inet_server_addr()` + `inet_server_port()` +
  // `pg_control_system().system_identifier`, because a RESTORED COPY KEEPS ITS NAME — comparing the name
  // alone proved "this database is called X" rather than "this is the server I meant". A LOGICAL restore
  // gets a new system_identifier and IS caught; a PHYSICAL clone (pg_basebackup, replica, snapshot)
  // copies it, so behind a proxy on the same address NOTHING here distinguishes it, and that limit is
  // documented rather than implied. `pg_control_system()` IS readable by an ordinary role on PG17
  // (verified with a plain LOGIN role holding no grants), so the composite is normally at full strength;
  // the `unavailable` path is defensive for a revoked EXECUTE or a restrictive managed provider, and an
  // `unavailable` identifier is never treated as a mismatch.
  //
  // Naming the target database is MANDATORY for a non-interactive write (a usage error before anything
  // connects), and the write then needs EITHER `--expect-system-id` OR `--accept-name-only`. Name, host and
  // port are all CLONE-INVARIANT -- a restored copy matches on all three -- so no number of them can
  // discharge the acknowledgement; only `system_identifier` differs for a logical restore. The audit row
  // records which route established the target, so it can never assert an acknowledgement was unnecessary
  // when nothing identified the server (round 18). An explicitly PINNED field that cannot be verified
  // is REFUSED rather than skipped -- the lenient unavailable rule applies only to the unpinned path. And a
  // role denied EXECUTE on pg_control_system() still works, because availability is settled before the
  // mutation transaction and the optional query is savepoint-wrapped (a bare try/catch leaves 25P02).
  //
  // A WRITE then requires the operator to name that database — `--expect-db <name>`, or typed at a TTY —
  // and REFUSES (exit 3, writing nothing) with neither, instead of reading consent into the absence of a
  // human. Round 11: a banner nobody can act on is a log line, not a safeguard, and the BOM id is no
  // protection either because a CLONE holds the same ids. The expectation is verified AGAIN inside the
  // mutation transaction against `current_database()`, so a connection that changes between the
  // pre-flight and the write is caught and the transaction aborts. `--list` and `--dry-run` need no
  // confirmation because they write nothing; `--dry-run` computes the real outcome and rolls it back.
  // That exemption is only safe because the WHOLE argument list is validated before the database module
  // is imported: an unknown flag, a missing value, a repeated flag, `--flag=value` or conflicting modes is
  // a usage error (exit 1) raised before any connection exists. Under a lenient parser `--dryrun` was
  // silently dropped and the run WROTE, which made the exemption the delivery mechanism (round 13).
  // The database name also lands in the audit row.
  //
  // For THIS test's property: it takes no plugin selection lock and writes no plugin key. It does take
  // COMPONENT_GRAPH_WRITE_LOCK_KEY, the same advisory lock every other writer of that graph takes, so
  // unlike most of this group it is safe beside a running app.
  // Reads orders, receipts, cost layers, cost entries and refunds to print the supplier, landed cost and COGS reports before and after, inside one READ ONLY transaction it rolls back. It writes nothing.
  'scripts/compare-purchase-and-cogs-reports.ts': 'operator-run-read',
  'scripts/deactivate-duplicate-bom.ts': 'operator-run-write',
  'scripts/find-aliased-purchase-bills.ts': 'operator-run-read',
  'scripts/generate-xero-demo-template.ts': 'operator-run-read',
  'scripts/invariant-check-preflight-fixture.ts': 'operator-run-write',
  'scripts/lib/xero-script-budget.ts': 'operator-run-read',
  'scripts/provision-instance.mjs': 'operator-run-write',
  'scripts/provision-xero-demo.ts': 'operator-run-write',
  'scripts/reconciliation-pack.ts': 'operator-run-read',
  'scripts/remove-xero-live-e2e-footprint.ts': 'operator-run-read',
  'scripts/repro-scjz68.ts': 'operator-run-write',
  'scripts/restore-stage-connectors.ts': 'operator-run-write',
  'scripts/retire-live-tenant-external-ids.ts': 'operator-run-write',
  'scripts/xero-daily-batch-refund-fixture.ts': 'operator-run-write',
  'scripts/stamp-scratch-database.ts': 'scratch-database-stamp',
  'lib/email-outbox.ts': 'lane-email-outbox-client',
  'prisma/seed.ts': 'seed',
  'scripts/rehearse-first-install.ts': 'throwaway-cluster-rehearsal',
}

function replayPaths(): string[] {
  const found: string[] = []
  for (const root of EXECUTION_ROOTS) {
    for (const path of executableFiles(join(REPO, root))) {
      const src = readFileSync(path, 'utf8')
      if (
        RUNS_A_DATABASE_CLI.test(src)
        || COPIES_EXTERNAL_DATA.test(src)
        || RUNS_A_MIGRATION_RUNNER.test(src)
        || SHELLS_A_DATABASE_TOOL.test(src)
        || RUNS_RUNTIME_ASSEMBLED_SQL.test(src)
        || (CLIENT_CONSTRUCTION_ROOTS.includes(root) && CONSTRUCTS_A_DATABASE_CLIENT.test(src))
      ) found.push(relative(REPO, path))
    }
  }
  return found.sort()
}

test('every path that can reach this database outside the app\'s transactions is classified', () => {
  // Pinned in BOTH directions: an unclassified new path fails here, and a classified one that
  // disappears fails here too, so the classification cannot rot into a list of files that no longer
  // exist while the scan quietly finds nothing.
  assert.deepEqual(replayPaths(), Object.keys(DATABASE_EXECUTION_PATHS).sort())
})

test('the inventory opens the file types a migration runner and a shell path actually live in', () => {
  // The round-7 walker collected `.ts`/`.tsx` under four roots, which is why `prisma migrate deploy`
  // and five shell scripts were absent from an inventory that read as complete. Asserting the
  // EXTENSIONS is asserting the thing that was wrong, rather than the symptom.
  const discovered = replayPaths()
  assert.ok(discovered.some((p) => p.endsWith('.sh')), 'shell scripts are opened')
  assert.ok(discovered.some((p) => p.endsWith('.mjs')), 'and .mjs tooling')
  assert.ok(
    discovered.filter((p) => DATABASE_EXECUTION_PATHS[p] === 'migration-runner').length >= 3,
    'and the migration runners are found, not assumed absent',
  )
})

const CURRENT_PLUGIN_SETTING_KEYS = new Set<string>(Object.values(INTEGRATION_PLUGIN_SETTING_KEYS))

/** Migrations that name ONLY plugin keys no current plugin uses, and why each is safe. */
const MIGRATIONS_THAT_DELETE_RETIRED_PLUGIN_KEYS: Record<string, string> = {
  '20261122140000_purge_retired_accounting_settings':
    'Deletes the plugin flag of a retired accounting connector. No current plugin reads or writes that key, '
    + 'so the active connector cannot change and there is nothing for the selection lock to serialize.',
  '20261126120000_purge_retired_storefront_wms_settings':
    'Deletes the plugin flags of a retired storefront and a retired WMS. No current plugin reads or writes '
    + 'either key, so the active connector cannot change and there is nothing for the selection lock to serialize.',
}

test('no repo migration writes a plugin selection key', () => {
  // The one thing that makes 'migration-runner' safe. Migrations run outside every lock this
  // application takes — `prisma migrate deploy` is a separate process against a database the app
  // may still be connected to — so a migration that set `plugin_xero_enabled` would change the
  // active accounting connector with nothing serializing it against the orphan-cancel sweep. Three
  // migrations here already write `settings`; none may write these keys.
  const migrationsDir = join(REPO, 'prisma', 'migrations')
  const offenders: string[] = []
  const retiredOnly: string[] = []
  let scanned = 0
  for (const entry of readdirSync(migrationsDir)) {
    const file = join(migrationsDir, entry, 'migration.sql')
    let src: string
    try {
      src = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    scanned += 1
    const named = [...src.matchAll(/plugin_\w+_enabled/g)].map((match) => match[0])
    // A key no current plugin uses selects nothing, so a migration that DELETES it cannot change
    // the active connector. Such a migration must still be reviewed and recorded below.
    const live = named.filter((key) => CURRENT_PLUGIN_SETTING_KEYS.has(key))
    if (live.length > 0) offenders.push(relative(REPO, file))
    else if (named.length > 0) retiredOnly.push(entry)
  }

  assert.ok(scanned > 0, 'the migration directory was actually read — an empty scan proves nothing')
  assert.deepEqual(
    offenders,
    [],
    'a migration cannot take the selection lock; move a plugin-key change into the application',
  )
  assert.deepEqual(
    retiredOnly.sort(),
    Object.keys(MIGRATIONS_THAT_DELETE_RETIRED_PLUGIN_KEYS).sort(),
    'a migration naming a plugin key no current plugin uses must be recorded, with why it is safe, in '
      + 'MIGRATIONS_THAT_DELETE_RETIRED_PLUGIN_KEYS',
  )
})

test('every EXTERNAL-SQL replay path takes the connector-selection lock first', () => {
  const offenders: string[] = []
  for (const path of replayPaths()) {
    if (DATABASE_EXECUTION_PATHS[path] !== 'replays-external-sql') continue
    const src = readFileSync(join(REPO, path), 'utf8')
    if (!/ACCOUNTING_CONNECTOR_SELECTION_LOCK_KEY/.test(src)) offenders.push(path)
  }
  assert.deepEqual(
    offenders,
    [],
    'these replay arbitrary SQL over settings/accounting_sync_logs without taking the selection lock',
  )
})

test('the restore holds the lock in a SESSION THE DUMP CANNOT REACH, and with no expiry', () => {
  // ROUND 8, FINDING 3 → ROUND 9, FINDING 2. Round 7 prepended `SELECT pg_advisory_xact_lock(k);` to
  // psql's stdin, so the lock was held by the very session that then executed the untrusted stream —
  // and any COMMIT/END/ROLLBACK in the dump released it mid-replay. Round 8 moved it to a Prisma
  // interactive transaction, which was the right session but the wrong LIFETIME: an interactive
  // transaction has a timeout, its clock starts before the lock is acquired, and when it expired it
  // released the lock while psql was still writing.
  //
  // It is now a dedicated `pg` session holding a SESSION advisory lock, which has no timeout at all.
  // Asserted at source level HERE because this file owns the inventory question ("does the replay
  // path take the lock at all"); the runtime ordering — acquired before spawn, released after exit
  // and after the backend is terminated — is asserted in tests/api/backup-restore.test.ts.
  const raw = readFileSync(join(REPO, 'app/api/backup/restore/route.ts'), 'utf8')
  // Comments stripped: this file DOCUMENTS the two shapes it no longer uses, and matching that
  // prose would be asserting against the explanation instead of the code.
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  assert.ok(
    /createRestoreSelectionLockHolder[\s\S]{0,2000}pg_try_advisory_lock/.test(src),
    'the holder takes a SESSION advisory lock on a connection of its own',
  )
  assert.ok(
    src.includes('pg_advisory_unlock'),
    'and releases it explicitly, rather than relying on a transaction ending',
  )

  // ROUND 10, FINDING 2. The release is now CONDITIONAL: a restore whose backend could not be
  // confirmed gone must keep the lock rather than hand it to a writer while the replay may still be
  // running. Asserted here because this file owns the question "can this lock lapse while external
  // SQL is still executing", which is the same question rounds 7, 8 and 9 each answered wrongly.
  assert.ok(
    /retainLock/.test(src),
    'the work can tell the holder to KEEP the lock',
  )
  assert.ok(
    /if \(retained !== null\)[\s\S]{0,400}else \{[\s\S]{0,400}pg_advisory_unlock/.test(src),
    'and the unlock is inside the ELSE of that decision — a retained lock is not released, and the '
      + 'session is not ended either, since ending it releases the lock as a side effect',
  )
  assert.ok(
    /pg_terminate_backend\(pid\) AS terminated/.test(src),
    'termination SELECTS pg_terminate_backend\'s boolean rather than counting rows: a signal that '
      + 'returned false used to be reported as a terminated backend',
  )
  assert.ok(
    /confirmed: true[\s\S]{0,200}rows\.length === 0|listed\.rows\.length === 0[\s\S]{0,120}confirmed: true/.test(src),
    'and "confirmed" means the catalogue no longer lists the backend, not that a signal was sent',
  )
  assert.ok(
    !src.includes('pg_advisory_xact_lock'),
    'NOT the transaction-scoped form: its lifetime is the transaction\'s, and an interactive '
      + 'transaction\'s timeout is what released the lock mid-restore in round 8',
  )
  assert.ok(
    !/\$transaction\(/.test(src),
    'and no interactive transaction is opened at all, so there is no timeout to reconcile against psql\'s',
  )
  assert.ok(
    !/child\.stdin\.write\(/.test(src),
    'nothing is written to psql stdin any more: a lock statement there would deadlock against the '
      + 'holder, and a lock held there could be released by the dump',
  )
  assert.ok(raw.includes("'--single-transaction'"), 'the replay is still one transaction, for atomicity')
  assert.ok(
    /validateRestoreSqlFile[\s\S]{0,400}createRestoreSqlScanner\(/.test(src),
    'and the validator LEXES the dump for transaction control — an import alone would satisfy a '
      + 'substring check while the old line-based rule was still what ran (round 9, finding 3)',
  )
})

/**
 * Migrations that mutate `settings` rows, and why each is safe.
 *
 * A migration runs OUTSIDE every lock this application takes — `prisma migrate deploy` is a separate
 * process against a database the app may still be connected to — so anything it does to these rows
 * is unserialized against the orphan-cancel sweep. A new one fails the test below until it is
 * reviewed and recorded here.
 */
const MIGRATIONS_THAT_MUTATE_SETTINGS: Record<string, string> = {
  '20260410180000_generic_payment_account_map':
    'Renames ONE key by exact literal match (xero_payment_account_map → accounting_payment_account_map). '
    + 'Touches no plugin key and no other row.',
  '20260819090000_accounting_sync_attempt_stamping_custody':
    'Deletes ONE key by exact literal match (accounting.money-attempt-stamping-since), the round-9 '
    + 'money-attempt epoch that `attemptStampingCustodyAt` replaces. Nothing reads it after this '
    + 'migration, so the delete cannot race a reader; it touches no plugin key and no other row.',
  '20261122140000_purge_retired_accounting_settings':
    'Deletes the plugin flag and the prefixed settings rows of a retired accounting connector, by one exact '
    + 'key and one escaped LIKE prefix. No current plugin key matches either, and nothing in the build reads '
    + 'those rows, so it cannot change the active connector or race the orphan-cancel sweep.',
  '20261126120000_purge_retired_storefront_wms_settings':
    'Deletes two plugin flags of retired connectors by exact key, plus two escaped LIKE prefixes of their '
    + 'settings rows. No current plugin key matches any of them, and nothing in the build reads those rows, '
    + 'so it cannot change the active connector or race the orphan-cancel sweep.',
  '20260819210000_xero_pin_write_consumes_release':
    'Deletes ONE key by exact literal match (xero_pin_release_witness), in two places: the backfill, '
    + 'and the body of the trigger it installs. Neither can reach a plugin key — the literal is the '
    + 'whole WHERE clause, there is no pattern and no wholesale form. The trigger outlives the '
    + 'migration and therefore fires at APPLICATION runtime, which is the part worth reviewing rather '
    + 'than the deploy: it fires only from a write of xero_expected_tenant_id, inside that writer\'s '
    + 'own transaction, and its only other statement clears three columns on the Xero accounting_tokens '
    + 'row. A caller writing that key while the orphan-cancel sweep runs is serialized the way any two '
    + 'writers of that row are; it takes no lock of its own and needs none, because the rows it '
    + 'touches are not the ones the selection lock fences (o3d-9tbz r9).',
}

test('no migration performs a WHOLESALE settings mutation', () => {
  // ROUND 9, FINDING 5. The previous migration assertion looked for literal `plugin_*_enabled`
  // names. A migration that deleted or rewrote the settings table wholesale would change every
  // plugin key without naming one — the same blind spot the restore route exposed at a different
  // scale, and one a name-based scan can never see.
  //
  // LIMIT, stated: this flags the SHAPE (`UPDATE`/`DELETE`/`TRUNCATE` against `settings`) and then
  // requires a human decision per migration. It does not decide for itself whether a given WHERE
  // clause is narrow enough — that is a SQL-semantics question, and guessing it is how a guard ends
  // up quietly permitting the case it was written for.
  const migrationsDir = join(REPO, 'prisma', 'migrations')
  const found: Record<string, string[]> = {}
  let scanned = 0
  for (const entry of readdirSync(migrationsDir)) {
    const file = join(migrationsDir, entry, 'migration.sql')
    let src: string
    try {
      src = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    scanned += 1
    const mutations = src.match(/(?:DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|UPDATE)\s+"?settings"?/gi) ?? []
    if (mutations.length > 0) found[entry] = mutations
  }

  assert.ok(scanned > 0, 'the migration directory was actually read — an empty scan proves nothing')
  assert.deepEqual(
    Object.keys(found).sort(),
    Object.keys(MIGRATIONS_THAT_MUTATE_SETTINGS).sort(),
    'an unreviewed settings mutation in a migration, or a reviewed one that has disappeared. Each '
      + 'must be recorded in MIGRATIONS_THAT_MUTATE_SETTINGS with why it cannot reach a plugin key.',
  )
})

test('the writer scan can actually FIND an unfenced plugin write — including in the seed', () => {
  // ROUND 9, FINDING 5. Every scan in this file asserts "no offenders", which proves the scan found
  // nothing and says nothing about whether it COULD. Fed the exact code Codex proposed — a plugin
  // key written from prisma/seed.ts, which was in neither guard before this round — it must fail.
  const seedWithPluginWrite = [
    "import { PrismaClient } from '../app/generated/prisma/client'",
    'const db = new PrismaClient({ adapter })',
    'async function main() {',
    "  await db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })",
    '}',
  ].join('\n')
  assert.equal(isUnfencedPluginWriter(seedWithPluginWrite), true, 'an unfenced seed plugin write is an offender')

  // The same write through the lock helper is not.
  assert.equal(
    isUnfencedPluginWriter(seedWithPluginWrite.replace('async function main() {', 'async function main() {\n  await lockIntegrationPluginSelection(db)')),
    false,
  )
  // A raw-SQL wipe of the table is an offender even though it names no key.
  assert.equal(isUnfencedPluginWriter("await client.query('delete from settings;')"), true)
  // And an ordinary settings write that names no plugin key is not.
  assert.equal(isUnfencedPluginWriter("await db.setting.upsert({ where: { key: 'public_app_url' } })"), false)

  // The seed is genuinely IN the scan's roots now, rather than merely being testable by it.
  assert.ok(SCANNED_ROOTS.includes('prisma'), 'prisma/ is scanned')
  assert.ok(
    isUnfencedPluginWriter(readFileSync(join(REPO, 'prisma/seed.ts'), 'utf8')) === false,
    'and today\'s seed passes it',
  )
})

test('no path takes a settings row lock and THEN the selection advisory lock', () => {
  // The only ordering that can deadlock against this helper. Every caller goes through
  // lockIntegrationPluginSelection (or the harness twin), which takes them the other way round; this
  // asserts nobody has hand-rolled the inverse.
  const offenders: string[] = []
  for (const root of SCANNED_ROOTS) {
    for (const path of sourceFiles(join(REPO, root))) {
      const rel = relative(REPO, path)
      if (MECHANISM_FILES.has(rel)) continue
      const src = readFileSync(path, 'utf8')
      if (!/ACCOUNTING_CONNECTOR_SELECTION_LOCK_KEY/.test(src)) continue
      const lockAt = src.indexOf('ACCOUNTING_CONNECTOR_SELECTION_LOCK_KEY')
      const rowLockBefore = src.slice(0, lockAt).search(/settings[\s\S]{0,200}?FOR UPDATE/i)
      if (rowLockBefore >= 0) offenders.push(rel)
    }
  }
  assert.deepEqual(offenders, [], 'these lock settings rows before taking the advisory lock — an inverted order deadlocks')
})
