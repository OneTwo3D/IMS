import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { join } from 'node:path'
import test from 'node:test'

import ts from 'typescript'

import {
  createRepoGraph,
  guardWriteSurface,
  prismaSurfaceOf,
  scanActionsDir,
  scanAuthenticationOnlyActions,
  scanSecretReadingActions,
  scanSource,
  scanTreeForInlineServerActions,
  scanUseServerOutsideActions,
  useServerModulesOutsideScanRoots,
} from './server-action-guard-scan'

// Regression guard for onetwo3d-ims-mgq1: every exported async function in a
// 'use server' module is a callable RPC endpoint, so it must either enforce an
// auth/authorization guard directly, or be explicitly listed here as public or
// as a facade that delegates to another guarded action. A NEW unguarded export
// fails this test until it is fixed or (with justification) allowlisted.
//
// The detection rules live in ./server-action-guard-scan.ts and are themselves
// tested in ./server-action-guard-detector.test.ts (o3d-hic9). This file owns
// only the policy: the allowlist, the inventory, and the tree they are applied to.
//
// o3d-512h round 3: every rule below is handed a resolving MODULE GRAPH
// (./module-graph.ts). "Delegates to a guarded action" is now something the rule
// checked rather than something the allowlist asserted, which is why six entries
// could be deleted outright this round rather than reworded again.

const ROOT = process.cwd()
const SCAN_ROOTS = ['app', 'lib', 'components']
const ACTIONS_DIR = path.join(ROOT, 'app', 'actions')
const ACTIONS_KEY_PREFIX = 'app/actions'

const graph = createRepoGraph(ROOT, SCAN_ROOTS)

// Identifiers that establish an auth/authorization boundary.
const GUARD_IDENTIFIERS = new Set([
  'requireAuth', 'requireRole', 'requireAdmin', 'requireFreshAuth', 'requireFreshAdmin', 'requireFreshRole',
  'requirePermission', 'requireFreshPermission', 'requireApiAuth', 'requireApiAdmin',
  'requireApiFreshAdmin', 'requireSupplier', 'assertSupplierOwnsResource',
  'requireMintsoftReadAccess', 'requireMintsoftWriteAccess', 'requireFreshMintsoftWriteAccess',
  'requireMintsoftReturnsWriteAccess', 'requireSyncPermission', 'requireFreshShoppingAdmin',
  'getVerifiedSession', 'consumeDestructiveActionCode', 'validateImportFile',
])

// Exports intentionally without a direct guard. Each entry needs a reason.
const ALLOWLIST: Record<string, string> = {
  // Pre-auth by design (account recovery / login ceremonies).
  'password-reset.ts:requestPasswordReset': 'password reset is pre-auth; rate-limited + anti-enumeration',
  'password-reset.ts:resetPassword': 'password reset is pre-auth; the one-time token IS the credential',
  'passkey.ts:getPasskeyAuthenticationOptions': 'pre-auth passkey login ceremony',
  'passkey.ts:verifyPasskeyAuthentication': 'pre-auth passkey login ceremony (one-time token bound)',
  // Public, static content.
  'help.ts:getHelpDocs': 'static product help content; lists bundled docs, reads no database',
  'help.ts:getHelpDoc': 'static product help content; slug is allowlisted/sanitized',
  // Public, static (non-sensitive) connector catalogue.
  'company.ts:getShoppingConnectors': 'returns static connector id/label/available metadata only',

  // o3d-512h round 3 — SIX ENTRIES DELETED, none of them by rewording.
  //
  //   * 'auth.ts:*' matched nothing: app/actions/auth.ts does not exist and has
  //     not for some time. A stale entry is a standing invitation to create a file
  //     with that name and inherit a blanket exemption nobody reviewed — so the
  //     "no dead entries" test below now fails the build on one.
  //   * 'shopping-sync.ts:getShoppingSyncLogsForConnector' claimed "dispatcher →
  //     guarded storefront sync-log actions; no unguarded arm". True, as it
  //     happens — and now VERIFIED, by resolution, so the claim does not need to
  //     be taken on trust or re-checked by hand each round.
  //   * a daily-batch module's wildcard said "verified: both getters gate on
  //     requirePermission(sync) and refresh delegates to one". Also true, also now
  //     machine-checked, so the exemption suppresses nothing and is gone. That the
  //     rule below FOUND it is the point: three of these six were only visible
  //     once something checked whether each entry was still about live code.
  //   * 'wms-sync.ts:*', 'wms-asn.ts:*' and 'wms-onboarding.ts:*' each carried a
  //     reason that admitted, in as many words, that the no-connector arm returns
  //     UNGUARDED. That is the accounting-sync defect in Mintsoft's dispatchers,
  //     and an allowlist entry describing a hole is not a reason, it is a bug
  //     report filed against yourself. All six endpoints now carry their own
  //     delegate's gate — 'sync' for the three reads, 'purchasing.receive' and
  //     'stock_control.transfer' for the two ASN creates, which do NOT share a
  //     permission and would have been wrong to gate alike.
  //
  // Nothing about accounting-sync.ts or accounting-batch.ts belongs here again
  // either: every dispatcher carries its delegate's gate (see the note at the top
  // of app/actions/accounting-sync.ts).

  // o3d-1fel — THE WILDCARD IS GONE, AND WITH IT THE LAST NON-FACADE EXEMPTION.
  //
  // A `'use server'` export is an endpoint in its OWN right — the dispatcher that
  // usually calls it is not on the wire between an attacker and it — so
  // "reachable only behind a gate" describes the app's call graph, not the
  // attack surface. That is the adjacent property: sound about routing, silent
  // about the thing the test exists to check.
  //
  // So every connector action module guards at its own boundary with
  // `requirePermission('sync')` (or stricter), like its dispatcher, and a module-level
  // wildcard exemption is not permitted.

  // o3d-512h round 7 left ONE RESIDUAL here, and o3d-1fel closed it by DELETING the
  // export rather than by describing it better.
  //
  // `app/actions/categories.ts` carried `export { buildProductCategoryPathDisplay }`
  // — a SYNCHRONOUS re-export from a `'use server'` module, published by nothing and
  // imported by nobody. Its own comment said it existed "so consumers don't have to
  // reach into lib/products/categories", and there were zero consumers: the stated
  // purpose was the whole justification and it was not true of the tree.
  //
  // The entry that stood here was honest about the part it could not settle —
  // whether Next's action protocol publishes a sync re-export, which is a `next build`
  // question this scanner deliberately does not answer. But an unanswerable question
  // about a DEAD export is not a question worth carrying: deleting the export answers
  // it in the only direction that is safe under either answer, and costs nothing.
  // The allowlist is now empty of unverified exports, and the rule below is what keeps
  // it that way — a re-added sync re-export lands on the left-hand side with nothing
  // to meet it.
}

test('every exported server action enforces an auth guard or is allowlisted', () => {
  const violations = scanActionsDir(ACTIONS_DIR, ALLOWLIST, scanSource, graph, ACTIONS_KEY_PREFIX)

  assert.deepEqual(
    violations,
    [],
    `Unguarded exported server action(s) found — add a guard or allowlist with a reason:\n${violations.join('\n')}`,
  )
})

/**
 * o3d-512h round 3 — an allowlist entry is a claim about code that exists.
 *
 * 'auth.ts:*' sat in the list above naming a file that had been gone for
 * releases. Nothing failed, because a suppression that suppresses nothing is
 * invisible — and the day someone adds app/actions/auth.ts, every export in it is
 * exempt on a reason written for different code. The same goes for a per-export
 * entry whose export was renamed.
 *
 * So the allowlist is checked against the tree: every entry must currently
 * suppress something. This is the same rule the branch applies to prose — a
 * justification that cannot be shown to be about live code does not get to stand.
 */
test('every allowlist entry actually suppresses a live violation — no dead exemptions', () => {
  const unsuppressed = new Set(scanActionsDir(ACTIONS_DIR, {}, scanSource, graph, ACTIONS_KEY_PREFIX))
  const dead: string[] = []

  for (const entry of Object.keys(ALLOWLIST)) {
    const [file, name] = splitEntry(entry)
    const covers = name === '*'
      ? [...unsuppressed].some((v) => v.startsWith(`${file}:`))
      : unsuppressed.has(entry)
    if (!covers) dead.push(entry)
  }

  assert.deepEqual(
    dead,
    [],
    'Allowlist entries that suppress nothing. Either the export gained a real guard '
    + '(delete the entry — that is the good direction), or the file/export was renamed '
    + 'or removed and the exemption is now a trap set for whoever recreates the name:\n'
    + dead.join('\n'),
  )
})

/**
 * o3d-1fel — A WILDCARD IS NOT AN EXEMPTION, IT IS A STANDING ONE.
 *
 * A module-level `file:*` entry is how unguarded endpoints stay invisible: the
 * entry is written when the module is believed to be a thin facade, and it
 * goes on clearing whatever that file exports for as long as it stands. Two
 * `file:*` entries survived one round, and the same hole survived with them. Demonstrated, not assumed:
 * appending
 *
 *   export async function exfiltrateEverything() {
 *     return db.user.findMany({ select: { id: true, email: true, passwordHash: true } })
 *   }
 *
 * to app/actions/help.ts left ALL FIFTEEN rules in this file green, because
 * `'help.ts:*'` cleared it on a reason written about two static-content getters.
 * The rule above is the one that exists to catch precisely that, and a wildcard
 * is what switched it off.
 *
 * So the allowlist must now name every export it clears, and this test is what
 * makes that structural rather than a convention: the set of exports the tree
 * ACTUALLY leaves unguarded must equal the set the allowlist NAMES. A wildcard
 * cannot satisfy it — `help.ts:*` is not the string `help.ts:getHelpDoc` — so
 * the ban needs no separate syntactic rule, and neither does the reverse
 * direction: a new unguarded export inside an already-allowlisted module lands
 * on the left-hand side with nothing on the right to meet it.
 *
 * This is deliberately stronger than "no dead exemptions" below, which only
 * asks each entry to suppress SOMETHING. Both stay: that one names the dead
 * entry, this one names the unlisted export, and the messages are what a
 * reviewer reads first.
 */
test('the allowlist names EXACTLY the exports the tree leaves unguarded — no open-ended wildcard', () => {
  const unguarded = scanActionsDir(ACTIONS_DIR, {}, scanSource, graph, ACTIONS_KEY_PREFIX).sort()

  // The walk reached the files. An empty left-hand side would satisfy the
  // equality against an empty allowlist while proving nothing at all, and this
  // whole file's failure mode is a rule that inspects nothing and reports green.
  assert.ok(
    unguarded.length > 0,
    'the scan found NO unguarded exports at all — that is a broken walk, not a clean tree: '
    + 'the pre-auth login and password-reset ceremonies are unguarded by design and must appear here',
  )

  assert.deepEqual(
    unguarded,
    Object.keys(ALLOWLIST).sort(),
    'The allowlist and the tree disagree. On the LEFT, an export with no guard that nothing '
    + 'names: gate it, or add it BY NAME with a reason — not by widening a module entry to `*`, '
    + 'which is how unguarded endpoints hide behind a reason written for a facade. '
    + 'On the RIGHT, an entry naming an export that is now guarded or gone: delete it.',
  )
})

test('every allowlist entry states a reason', () => {
  for (const [entry, reason] of Object.entries(ALLOWLIST)) {
    assert.ok(reason.trim().length > 0, `${entry} needs a stated reason`)
  }
})

/**
 * o3d-hic9: the directive, not the directory, is what creates the endpoint.
 * Scanning only app/actions/ left every `'use server'` module elsewhere
 * unexamined — which is how lib/connectors/woocommerce/products.ts came to
 * export an unauthenticated WooCommerce SKU probe.
 */
const OUTSIDE_ACTIONS_ALLOWLIST: Record<string, string> = {}

test('every `use server` export OUTSIDE app/actions enforces an auth guard or is allowlisted', () => {
  const violations = scanUseServerOutsideActions(
    ROOT,
    SCAN_ROOTS,
    OUTSIDE_ACTIONS_ALLOWLIST,
    scanSource,
    graph,
  )

  assert.deepEqual(
    violations,
    [],
    `Unguarded exported server action(s) found outside app/actions:\n${violations.join('\n')}`,
  )
})

/**
 * o3d-512h round 7, Codex finding 1 — THE INLINE ACTION.
 *
 * The two rules above both begin by asking whether the FILE carries the
 * directive. An inline server action lives in a file that does not:
 *
 *   async function save(form: FormData) { 'use server'; await db.thing.update(…) }
 *
 * declared inside a page component is a registered server reference with a public
 * id, callable by anyone who ever loaded the page, with every declared parameter
 * under their control. It was outside the scanners' INPUT entirely — not judged
 * leniently, not seen.
 *
 * The tree has none today. That is the reason to add the rule now rather than the
 * reason not to: the first one written must land red, not be discovered by the
 * next review round.
 */
const INLINE_ACTION_ALLOWLIST: Record<string, string> = {}

test('every INLINE `use server` function enforces an auth guard', () => {
  const violations = scanTreeForInlineServerActions(ROOT, SCAN_ROOTS, INLINE_ACTION_ALLOWLIST, graph)

  assert.deepEqual(
    violations,
    [],
    'Inline `use server` function(s) with no verified guard. An inline action is a public HTTP '
    + 'endpoint exactly as an exported one is — its id ships to the browser and its arguments come '
    + 'off the wire. Gate it, or move it into app/actions where the rest of the rules apply:\n'
    + violations.join('\n'),
  )
})

/**
 * o3d-512h round 7, Codex finding 3 — WHAT THE GUARDS THEMSELVES WRITE.
 *
 * The write-ordering rule exempts a pinned guard's own writes, because a denial
 * that records itself is still a denial. Round 6 read that exemption off the
 * DECLARATION, so a guard that also deleted rows carried the deletion past every
 * later check. It is now a statement about MODELS
 * (AUDITED_CONTROL_WRITE_MODELS) — and this pin makes even an exempt write
 * visible, because today the honest answer is that no pinned guard writes
 * anything at all.
 *
 * An empty object is the expected state. A guard acquiring a write shows up here
 * as a diff to argue about, whether or not the exemption still covers it.
 */
test('no pinned guard mutates anything — the write exemption is currently vacuous', () => {
  assert.deepEqual(
    guardWriteSurface(graph),
    {},
    'A pinned auth guard now WRITES. If the write is part of the control (a denial audit row, a '
    + 'session touch) it must be named in AUDITED_CONTROL_WRITE_MODELS with a reason; anything '
    + 'else is a business write, and the guard will stop exempting it — every check placed after '
    + 'that guard loses its credit. Either way this is a decision, not a refresh.',
  )
})

/**
 * o3d-512h: authentication is not an answer to an authorization question.
 *
 * The two rules above ask only "is there a guard at all", and that is precisely
 * how the first sweep of this branch walked past
 * app/actions/company.ts:getEmailSettings — it held `requireAuth`, so it was
 * never a violation, while handing the decrypted SMTP configuration to every
 * signed-in role including SUPPLIER. The generic `getSetting` sibling was found
 * and fixed because it had NO guard; the one that had the wrong guard did not
 * register.
 *
 * This third rule is what makes a repeat cost a red build rather than another
 * review round: an endpoint that reaches the settings-store readers (which
 * decrypt SENSITIVE_SETTING_KEYS) must hold an authorization guard, not just an
 * authentication one.
 *
 * The allowlists are empty and should stay that way — an endpoint reading a
 * credential under authentication only is the defect, not a shape to excuse.
 */
const SECRET_READ_ALLOWLIST: Record<string, string> = {}

test('every server action reading a stored secret holds an authorization guard, not just requireAuth', () => {
  const violations = scanActionsDir(
    ACTIONS_DIR,
    SECRET_READ_ALLOWLIST,
    scanSecretReadingActions,
    graph,
    ACTIONS_KEY_PREFIX,
  )

  assert.deepEqual(
    violations,
    [],
    `Server action(s) reading stored settings behind authentication only — these decrypt SENSITIVE_SETTING_KEYS, so they need requirePermission/requireRole:\n${violations.join('\n')}`,
  )
})

test('the same secret-read rule applies OUTSIDE app/actions', () => {
  const violations = scanUseServerOutsideActions(
    ROOT,
    SCAN_ROOTS,
    SECRET_READ_ALLOWLIST,
    scanSecretReadingActions,
    graph,
  )

  assert.deepEqual(
    violations,
    [],
    `Secret-reading 'use server' export(s) behind authentication only, outside app/actions:\n${violations.join('\n')}`,
  )
})

/**
 * o3d-512h — the AUTHENTICATION-ONLY inventory.
 *
 * ROUND 3 CHANGED WHAT THIS MEANS. It used to be a 78-line list of business
 * reads, defended as "requireAuth is the right answer for most of these". It was
 * not: `requireAuth` answers "is someone signed in", and SUPPLIER — an external
 * company we issue a login to — is signed in. Every entry on that list was a
 * supplier-reachable endpoint, and purchase-orders.ts:getPurchaseOrder was
 * handing a supplier any other supplier's order by id.
 *
 * Those 70-odd endpoints now hold `requireInternalUser`, which is an
 * authorization gate, so they are simply not on this list any more. What is left
 * is the set for which authentication genuinely IS the whole answer: endpoints
 * that are SELF-SCOPED by session.user.id — your own profile, your own passkeys.
 * A supplier reaching those reaches only its own row, which is the property that
 * makes the gate sufficient.
 *
 * Adding an entry therefore means asserting that new claim, in the diff:
 * this endpoint is self-scoped to the caller, and an external principal reading
 * it reads nothing but its own.
 */
const AUTHENTICATION_ONLY_ACTIONS: string[] = [
  'passkey.ts:deletePasskey',
  'passkey.ts:getPasskeyRegistrationOptions',
  'passkey.ts:listPasskeys',
  'passkey.ts:renamePasskey',
  'passkey.ts:verifyPasskeyRegistration',
  'profile.ts:changePassword',
  'profile.ts:getProfileData',
  'profile.ts:updatePictureUrl',
  'profile.ts:updateProfile',
]

/**
 * o3d-512h round 3, Codex finding 3 — WHAT each of those endpoints reaches.
 *
 * The inventory pinned WHICH endpoints are authentication-only and said nothing
 * about what they return, so an endpoint could start serving privileged rows
 * without ever leaving the list — which is the exact question the inventory
 * exists to force. Worse, it could not have caught the class it was written for:
 * settings.ts:getAccountCodes and purchase-orders.ts:getBillPaymentAccounts
 * reached the stored chart of accounts through a helper two modules away, and
 * nothing in their own source looked like an accounting read.
 *
 * The module graph resolves through those helpers, so the pin can be about the
 * DATA SURFACE: the Prisma models each endpoint reaches, transitively, through
 * every callee that resolves. A self-scoped profile read that starts touching
 * `supplier`, `purchaseOrder` or `setting` turns the build red on the line that
 * names the model, whatever its gate still says.
 *
 * `activityLog` appears on the mutations because logActivity writes one; that is
 * a write of the caller's own action, not a read of anyone's data.
 *
 * WHAT THIS PIN DOES NOT DO — Codex round 4, finding 4.
 *
 * Round 3 presented this as covering the supplier-isolation class. It does not.
 * It pins WHICH models an endpoint reaches; the inventory's whole justification
 * is that each endpoint is SCOPED TO THE CALLER, and scope is not a property of
 * the model list. `db.user.findUnique` looks identical whether the filter is the
 * session's own id or an id from the request, so the escalation the inventory
 * exists to prevent — an endpoint every signed-in principal may call starting to
 * return somebody else's row — can happen without this pin moving a character.
 * Anything pinned here in the name of self-scoping would be a proxy for the
 * property, and a proxy accepted as the property is the defect this whole branch
 * has been unwinding.
 *
 * So it is not pinned here. It is EXECUTED, in
 * tests/security/authentication-only-self-scoping.test.ts: every endpoint on the
 * list below is called as an external SUPPLIER principal, with foreign ids where
 * it takes one, and every query it issues is inspected for the caller's own id.
 * That file also asserts its coverage is exactly this inventory, so a new
 * authentication-only endpoint cannot arrive with the self-scoping claim merely
 * assumed. The two pins answer different questions and neither substitutes for
 * the other: this one is static reach, that one is observed scope.
 */
const AUTHENTICATION_ONLY_PRISMA_SURFACE: Record<string, string[]> = {
  'passkey.ts:deletePasskey': ['$transaction', 'activityLog', 'passkey', 'user'],
  'passkey.ts:getPasskeyRegistrationOptions': ['oneTimeToken', 'setting', 'user'],
  'passkey.ts:listPasskeys': ['passkey'],
  'passkey.ts:renamePasskey': ['activityLog', 'passkey'],
  'passkey.ts:verifyPasskeyRegistration': ['$transaction', 'activityLog', 'oneTimeToken', 'passkey', 'setting', 'user'],
  // passkey and oneTimeToken: a password change removes the CALLER'S OWN passkeys and reset links (lib/auth/credential-reset.ts),
  // every write keyed on session.user.id.
  // mobileDevice: reachable in the shared helper's text only. It is written when a reset asks to clear the scanner PIN,
  // and changePassword passes `scannerPin: 'keep'` (tests/security/credential-reset-paths.test.ts).
  'profile.ts:changePassword': ['$transaction', 'activityLog', 'mobileDevice', 'oneTimeToken', 'passkey', 'user'],
  'profile.ts:getProfileData': ['user'],
  'profile.ts:updatePictureUrl': ['activityLog', 'user'],
  'profile.ts:updateProfile': ['activityLog', 'user'],
}

const AUTHENTICATION_ONLY_OUTSIDE_ACTIONS: string[] = []

test('the set of server actions gated on AUTHENTICATION ONLY is exactly the pinned inventory', () => {
  const found = scanActionsDir(
    ACTIONS_DIR,
    {},
    scanAuthenticationOnlyActions,
    graph,
    ACTIONS_KEY_PREFIX,
  ).sort()

  assert.deepEqual(
    found,
    [...AUTHENTICATION_ONLY_ACTIONS].sort(),
    'An endpoint moved into or out of authentication-only gating. If you ADDED one, say in the '
    + 'diff why an EXTERNAL principal — a SUPPLIER session — may call it, which for an '
    + 'authentication-only endpoint means showing it is scoped to that caller\'s own row. '
    + 'If you REMOVED one by giving it a real authorization gate, just delete the line.',
  )
})

test('the pinned inventory also pins WHAT each endpoint reaches, not only its gate', () => {
  const surface = prismaSurfaceOf(
    AUTHENTICATION_ONLY_ACTIONS.map((entry) => {
      const [file, name] = splitEntry(entry)
      return { key: entry, file: `${ACTIONS_KEY_PREFIX}/${file}`, name }
    }),
    graph,
  )

  assert.deepEqual(
    surface,
    AUTHENTICATION_ONLY_PRISMA_SURFACE,
    'The DATA SURFACE of an authentication-only endpoint changed. The gate did not have to '
    + 'move for this to be a privilege escalation: an endpoint every signed-in principal may '
    + 'call, including SUPPLIER, now reaches a different set of tables. Justify the new model '
    + 'in the diff — or give the endpoint an authorization gate, which removes it from the '
    + 'inventory and from this pin.',
  )
})

test('the authentication-only inventory covers `use server` modules OUTSIDE app/actions too', () => {
  const found = scanUseServerOutsideActions(
    ROOT,
    SCAN_ROOTS,
    {},
    scanAuthenticationOnlyActions,
    graph,
  ).sort()

  assert.deepEqual(
    found,
    [...AUTHENTICATION_ONLY_OUTSIDE_ACTIONS].sort(),
    'An endpoint outside app/actions moved into or out of authentication-only gating.',
  )
})

test('the pinned inventory names no endpoint this branch gave an authorization gate', () => {
  // The ones this branch moved off requireAuth, across all three rounds. If any
  // reappears above, a later edit put it back on authentication only — which is
  // the regression, not a stale list to refresh.
  const regated = [
    'company.ts:getEmailSettings',
    'settings.ts:getAccountCodes',
    'settings.ts:getSetting',
    'settings.ts:getUsers',
    'purchase-orders.ts:getBillPaymentAccounts',
    'purchase-orders.ts:getPurchaseOrder',
    'purchase-orders.ts:getPurchaseOrders',
    'purchase-orders.ts:getSupplierLastPrices',
    'purchase-orders.ts:getGoodsPosForLinking',
    'purchase-orders.ts:getLinkedFreightPos',
    'allocation.ts:getOrderAllocations',
    'allocation.ts:getOrderShipments',
    'allocation.ts:getOrderFulfillmentRequirements',
  ]
  for (const name of regated) {
    assert.ok(
      !AUTHENTICATION_ONLY_ACTIONS.includes(name),
      `${name} was gated on a permission by o3d-512h; it must not be back on requireAuth`,
    )
  }
})

function splitEntry(entry: string): [string, string] {
  const sep = entry.lastIndexOf(':')
  return [entry.slice(0, sep), entry.slice(sep + 1)]
}

// ---------------------------------------------------------------------------
// Round 8, Codex finding 1 — THE FILE NOBODY OWNED, AND THE ROOTS NOBODY CHECKED
// ---------------------------------------------------------------------------

/**
 * Two filters described the same boundary in different words, and a file fell
 * between them. `scanActionsDir` took `.ts`; `scanUseServerOutsideActions` took
 * `.ts` and `.tsx` and then skipped anything sitting directly in app/actions
 * because "it is covered by scanActionsDir". So `app/actions/wipe.tsx` — a
 * `'use server'` module in the directory this whole file is named after,
 * publishing an unguarded `deleteMany` — was covered by NEITHER, and every rule
 * here returned green on it.
 *
 * Round 7 argued that a scanner which cannot see an endpoint reports it green
 * forever and then answered it for directives behind comments and for inline
 * actions. This is the same sentence about the INPUT WALK, which is the one place
 * that argument had not been applied.
 *
 * Built on disk rather than in a fixture graph on purpose: the defect was in the
 * directory walkers, and a walker can only be tested against directories.
 */
test('a `use server` module in app/actions is scanned WHATEVER its extension', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'o3d-512h-'))
  try {
    mkdirSync(path.join(tmp, 'app', 'actions'), { recursive: true })
    mkdirSync(path.join(tmp, 'lib', 'auth'), { recursive: true })
    writeFileSync(
      path.join(tmp, 'lib/auth/server.ts'),
      'export async function requirePermission(p: string) { void p }\n',
    )
    const unguarded = `'use server'
import { db } from '@/lib/db'
export async function wipeEverything(id: string) {
  await db.purchaseOrder.deleteMany({ where: { id } })
}
`
    for (const name of ['wipe.tsx', 'wipe.mts', 'wipe.js', 'wipe.jsx']) {
      writeFileSync(path.join(tmp, 'app', 'actions', name), unguarded)
    }
    // A test file next to them must still be ignored, or the rule has just
    // started scanning its own fixtures.
    writeFileSync(path.join(tmp, 'app', 'actions', 'wipe.test.tsx'), unguarded)

    const found = [
      ...scanActionsDir(path.join(tmp, 'app', 'actions'), {}, scanSource, undefined, 'app/actions'),
      ...scanUseServerOutsideActions(tmp, ['app', 'lib'], {}, scanSource, undefined),
    ].sort()

    assert.deepEqual(
      found,
      ['wipe.js:wipeEverything', 'wipe.jsx:wipeEverything', 'wipe.mts:wipeEverything', 'wipe.tsx:wipeEverything'],
      'a `use server` module in app/actions must be scanned whatever it is named — and a .test file must not be',
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

/**
 * SCAN_ROOTS is a three-name array at the top of this file, and until round 8
 * nothing asserted it covered anything. A `'use server'` module under `types/`,
 * `scripts/`, `proxy.ts` at the repo root, or a directory created next week is
 * compiled and published by Next exactly like one under `app/` — while every rule
 * here walks somewhere else.
 *
 * The fix is not a longer root list, which decays the same way. It is that the
 * residue is enumerated and pinned: anything mentioning `use server` outside the
 * roots must appear below with a reason, and a new one fails this test with its
 * own path in the message. Unrecognised fails; it does not pass.
 */
const ARCHIVED_CONNECTOR_REASON =
  'ARCHIVED, and unreachable by construction Next mints a server '
  + 'action when it COMPILES a module carrying the directive, and it compiles only what the module '
  + 'graph rooted at app/ reaches. Nothing under app/, lib/, components/ or scripts/, and no '
  + 'repository-root module, imports anything under archive/ — asserted below, by a walk, not by inspection — and archive/ is excluded from '
  + 'tsconfig and eslint besides. See archive/connectors/README.md.'

const USE_SERVER_OUTSIDE_SCAN_ROOTS: Record<string, string> = {
  // Sealed archive modules that still carry the directive; each must be listed while its file exists.
  'archive/connectors/quickbooks/app/actions/quickbooks-daily-batch.ts': ARCHIVED_CONNECTOR_REASON,
  'archive/connectors/quickbooks/app/actions/quickbooks-sync.ts': ARCHIVED_CONNECTOR_REASON,
  'scripts/check-server-action-auth-bypass.mjs':
    'a CHECKER, not an endpoint: it greps the tree for the directive. Ships nothing to Next.',
}

test('no `use server` module hides outside the scanned roots', () => {
  const outside = useServerModulesOutsideScanRoots(ROOT, SCAN_ROOTS).filter(
    (f) => !f.startsWith('tests/') && !f.startsWith('e2e/'),
  )

  assert.deepEqual(
    outside,
    Object.keys(USE_SERVER_OUTSIDE_SCAN_ROOTS).sort(),
    'A module outside app/ lib/ components/ mentions `use server`. The directive creates the '
    + 'endpoint, not the directory — so either bring the directory into SCAN_ROOTS (and let every '
    + 'rule in this file judge it), or list it above with a reason it publishes nothing. '
    + '"There is nothing there today" is the argument this file exists to stop anyone from making.',
  )
})

test('every outside-the-roots exemption states a reason', () => {
  for (const [file, reason] of Object.entries(USE_SERVER_OUTSIDE_SCAN_ROOTS)) {
    assert.ok(reason.trim().length > 0, `${file} needs a stated reason`)
  }
})

/**
 * THE ARCHIVE EXEMPTION'S OWN PRECONDITION.
 *
 * Two archived modules carry `'use server'`, and the reason they are exempt is that nothing compiles
 * them — which is a claim about the IMPORT GRAPH, not about a directory name. A single import of an
 * archived module from live code would pull it into Next's graph and mint its actions, with the
 * exemption above still cheerfully saying it publishes nothing. So the claim is checked here, by
 * walking the live roots and the repository-root modules (Next compiles `proxy.ts`, `next.config.ts`
 * and `instrumentation.ts` from there) for any specifier that reaches `archive/`.
 *
 * The specifiers are read from the SYNTAX TREE, so an import spelled inside a comment or a string is
 * not one. That is why this file can name and plant such imports without exempting itself.
 *
 * NOT VACUOUS: the walk asserts it read a non-trivial number of files before concluding, and the
 * planted tree below shows every covered location turning it red.
 */
const ARCHIVE_GUARD_ROOTS = ['app', 'lib', 'components', 'scripts', 'prisma', 'types', 'e2e', 'tests']
const MODULE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/

/** Every module specifier `source` loads: import, re-export, `import x = require`, `import()`, `require()`. */
function moduleSpecifiers(fileName: string, source: string): string[] {
  const found: string[] = []
  const add = (node: ts.Node | undefined): void => {
    if (!node) return
    if (ts.isStringLiteralLike(node)) found.push(node.text)
    // `import(`../archive/${name}`)`: the fixed head is what says where it reaches.
    else if (ts.isTemplateExpression(node)) found.push(node.head.text)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier)
    else if (ts.isExternalModuleReference(node)) add(node.expression)
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal)
    else if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) add(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false))
  return found
}

/** The repository-root modules (not recursive) and everything under `ARCHIVE_GUARD_ROOTS`. */
function archiveImporters(repoRoot: string): { offenders: string[]; scanned: string[] } {
  const offenders: string[] = []
  const scanned: string[] = []
  const check = (rel: string): void => {
    scanned.push(rel)
    const source = readFileSync(join(repoRoot, rel), 'utf8')
    // `archive` as a whole path segment: '@/archive/…', '../archive/…', 'archive/…'.
    if (moduleSpecifiers(rel, source).some((specifier) => /(^|\/)archive\//.test(specifier))) offenders.push(rel)
  }
  const walk = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(join(repoRoot, dir))
    } catch {
      return
    }
    for (const entry of entries) {
      const rel = `${dir}/${entry}`
      if (statSync(join(repoRoot, rel)).isDirectory()) {
        if (entry === 'node_modules' || entry === 'generated') continue
        walk(rel)
        continue
      }
      if (MODULE_FILE.test(entry)) check(rel)
    }
  }
  for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
    if (entry.isFile() && MODULE_FILE.test(entry.name)) check(entry.name)
  }
  for (const root of ARCHIVE_GUARD_ROOTS) walk(root)
  return { offenders: offenders.sort(), scanned }
}

test('no live module imports anything from archive/ — which is what makes the exemption above true', () => {
  const { offenders, scanned } = archiveImporters(ROOT)

  assert.ok(scanned.length > 200, `the walk must actually read the tree — it scanned ${scanned.length} files`)
  for (const rootModule of ['proxy.ts', 'next.config.ts', 'instrumentation.ts']) {
    assert.ok(scanned.includes(rootModule), `the walk must read the repository-root module ${rootModule}`)
  }
  assert.deepEqual(
    offenders, [],
    'A live module imports from archive/. That pulls an archived module into Next\'s compile graph, '
    + 'which mints every `use server` export in it as a real endpoint — and the exemption list above '
    + 'says those modules publish nothing. Either revive the connector properly (git mv it back) or '
    + 'delete the import.',
  )
})

test('the archive-import guard reaches repository-root modules, e2e/ and tests/, in every import form', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'o3d-archive-guard-'))
  try {
    const plant = (rel: string, source: string): void => {
      mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true })
      writeFileSync(path.join(tmp, rel), source)
    }
    const planted: Record<string, string> = {
      'proxy.ts': "import '@/archive/a'\n",
      'next.config.mjs': "export * from './archive/a'\n",
      'instrumentation.cts': "import a = require('./archive/a')\n",
      'e2e/a.spec.ts': "const a = require('../archive/a')\n",
      'tests/deep/a.test.ts': "const a = await import('../../archive/a')\n",
      'tests/b.ts': 'const a = await import(`@/archive/${name}`)\n',
      'types/c.ts': "export type A = typeof import('archive/a')\n",
      'lib/d.ts': "import { a } from '@/archive/a'\n",
    }
    for (const [rel, source] of Object.entries(planted)) plant(rel, source)
    // None of these loads anything from the archive.
    plant('lib/quiet.ts', [
      "// import '@/archive/a'",
      "const text = \"import '@/archive/a'\"",
      "import route from '@/app/api/cron/product-lifecycle-archive/route'",
      '',
    ].join('\n'))
    plant('archive/self.ts', "import '@/archive/a'\n")

    assert.deepEqual(archiveImporters(tmp).offenders, Object.keys(planted).sort())
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
