/**
 * Xero OAuth2 token management for standard Web App (authorization_code grant).
 *
 * Flow: save credentials → redirect user to Xero consent screen →
 * Xero redirects back to /api/accounting/callback with auth code →
 * callback exchanges code for access + refresh tokens.
 */

import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { setAuthToken, consumeAuthToken } from '@/lib/auth/token-store'
import { notify } from '@/lib/notifications'
import { decryptSecret, encryptSecret, hasEncryptionKey, isEncryptedValue } from '@/lib/secrets'
import { deserializeSettingValue, getSettingValue, serializeSettingValue } from '@/lib/settings-store'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { connectorFetch } from '@/lib/security/connector-fetch'
import { orderedAccountingBindingWrites, runOrderedAccountingBindingWrites } from '@/lib/connectors/accounting-binding-lock-order'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'
import { clearXeroReferenceCache } from './api'
import { reserveSharedXeroCallForDirectRead } from './shared-call-budget'
import {
  readPreviousMappingOrganisation,
  resetAccountMappingForOrganisationChange,
  xeroAccountMappingResetMessage,
  type AccountMappingResetOutcome,
} from './account-mapping-rebind'
import { parseGrantedScopes, scopesFromTokenResponse, XERO_SCOPE_STRING } from './scopes'
import {
  demoOrgConnectRefusal, nameOnlyGuardWarning, parseXeroReleaseWitness, readXeroTenantAllowList,
  selectXeroTenant, storedXeroConnectionRefusal, xeroDemoOrgVerdict, xeroPinAbsenceVerdict,
  xeroTenantBindingRaceMessage, XERO_PIN_RELEASE_WITNESS_SETTING_KEY, XERO_TENANT_PIN_SETTING_KEY,
  type XeroConnectionSummary, type XeroReleaseWitness, type XeroStoredBinding, type XeroTenantAllowList,
} from './tenant-guard'
import { describeUpstreamBody } from '@/lib/observability/upstream-body'

const XERO_AUTHORIZE_URL = 'https://login.xero.com/identity/connect/authorize'
const XERO_CONNECTOR = 'xero'
const XERO_OAUTH_STATE_PREFIX = 'xero_oauth_state:'
const XERO_OAUTH_STATE_TTL_MS = 10 * 60 * 1000 // 10 minutes
const XERO_TOKEN_URL = 'https://identity.xero.com/connect/token'
const XERO_CONNECTIONS_URL = 'https://api.xero.com/connections'
const XERO_ORGANISATION_URL = 'https://api.xero.com/api.xro/2.0/Organisation'
// The scope list lives in ./scopes alongside the per-sync-type requirements and the validation, so what
// we ASK for and what we CHECK can never drift apart (o3d-g2i). Adding a scope only takes effect after a
// RECONNECT: a refreshed token carries only the scopes granted at the original consent, which is why the
// grant is now recorded and checked rather than assumed.

type TokenResponse = {
  access_token: string
  refresh_token?: string
  expires_in: number
  token_type: string
  /**
   * What Xero granted. NOT guaranteed to be present, and may be a string or an array — the authoritative
   * copy is the `scope` claim inside the access-token JWT, which scopesFromTokenResponse falls back to.
   */
  scope?: string | string[]
}

type XeroConnection = {
  id: string
  tenantId: string
  tenantName: string
  tenantType: string
}

type StoredAccountingToken = {
  id: string
  accessToken: string
  refreshToken: string | null
  expiresAt: Date
  tenantId: string
  tenantName: string | null
  grantedScopes: string | null
  /**
   * Xero's `IsDemoCompany` for this organisation, as read from GET /Organisation at the consent that
   * established this connection — or null when it was never read (o3d-9tbz r3).
   *
   * Null is load-bearing and is NOT the same as false. A token stored before XERO_REQUIRE_DEMO_ORG
   * existed, or one that arrived inside a restored dump from another environment, knows nothing about
   * its own organisation; under that key it is refused as UNVERIFIED, with a remedy (reconnect) that
   * differs from the one for an organisation Xero has actually told us is not a demo company.
   */
  tenantIsDemo: boolean | null
  /**
   * Which CONSENT this row belongs to — re-minted at every binding, carried unchanged through every
   * refresh (o3d-9tbz r5).
   *
   * Read here so the refresh can name it in the WHERE clause of its own write. Null is a generation
   * like any other, not a missing value: it is what a row written before this column existed carries,
   * and the predicate matches null to null so those instances keep refreshing without a reconnect.
   */
  connectionGeneration: string | null
  /**
   * When the pin was deliberately released by the documented Demo-reset recovery — or null (r6).
   *
   * Read here for the same reason the generation is: it is compared AT THE WRITE. A refresh that began
   * before a release must not carry a stale "not released" back over a row that has since been
   * released, because that would silently re-arm the missing-pin halt about half an hour after an
   * operator performed a documented recovery correctly.
   *
   * The two fields beside it are what the release was FOR (r7) — the generation this row carried at the
   * release, and the organisation the deleted pin named. They travel with `pinReleasedAt` everywhere:
   * written together, carried together, cleared together, and compared together at the write. A receipt
   * that can be separated from the state it describes is the r7 finding.
   */
  pinReleasedAt: Date | null
  pinReleasedGeneration: string | null
  pinReleasedTenantId: string | null
}

type OAuthStatePayload = {
  initiatorUserId: string
  returnPath: string | null
}

// Both keys are owned by tenant-guard.ts (r9). The rule that a pin write consumes an outstanding
// release is a statement ABOUT these two rows — enforced in the database by the trigger in
// `20260819210000_xero_pin_write_consumes_release`, and spelled for raw-SQL writers by
// `xeroPinEstablishmentStatements` — so they cannot be spelled independently by each writer.
const XERO_EXPECTED_TENANT_KEY = XERO_TENANT_PIN_SETTING_KEY
/**
 * The half of a pin-release receipt that stays with the INSTANCE (o3d-9tbz r8 finding 2).
 *
 * Written into `settings` by the transaction that deletes the pin and stamps the token row, so a
 * release is recorded in both tables or in neither; deleted by `bindXeroTenant`, which writes a pin
 * again and ends the release, and by `disconnect()`, which removes the binding entirely. It exists
 * because everything r7 checks the receipt against is a column on the same row as the receipt: a
 * restored `accounting_tokens` row brings its own corroboration and agrees with itself. This does not
 * travel with that row.
 */
const XERO_PIN_RELEASE_WITNESS_KEY = XERO_PIN_RELEASE_WITNESS_SETTING_KEY
const REFRESH_EARLY_MS = 2 * 60 * 1000
/**
 * #1132 R2-MED-1: a grant getAccessToken() returns stays valid for at least this long, so a caller that resolves it before a bounded window
 * (the refund delete's locked transaction) can use it for the whole window without a refresh inside it. Pinned against that window by a test.
 */
export const XERO_TOKEN_MIN_VALIDITY_MS = REFRESH_EARLY_MS

let refreshInFlight: Promise<XeroAccessGrant | null> | null = null

function buildBasicAuth(clientId: string, clientSecret: string): string {
  return Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
}

async function readStoredToken(): Promise<StoredAccountingToken | null> {
  const row = await db.accountingToken.findUnique({ where: { connector: XERO_CONNECTOR } })
  if (!row) return null

  const accessToken = decryptSecret(row.accessToken)
  const refreshToken = row.refreshToken ? decryptSecret(row.refreshToken) : null

  if (hasEncryptionKey() && (!isEncryptedValue(row.accessToken) || (row.refreshToken && !isEncryptedValue(row.refreshToken)))) {
    try {
      // Scoped to the exact row that was READ — same organisation, same ciphertext (o3d-9tbz r4). This
      // is the refresh defect's smaller twin: it re-writes token material read a moment ago, so keyed on
      // `connector` alone it could re-encrypt a retired organisation's tokens on top of a connection
      // that had since been rebound. A miss means the row moved on and the migration is simply not
      // needed; it was always best-effort.
      await db.accountingToken.updateMany({
        where: { connector: XERO_CONNECTOR, tenantId: row.tenantId, accessToken: row.accessToken },
        data: {
          accessToken: encryptSecret(accessToken),
          refreshToken: refreshToken ? encryptSecret(refreshToken) : null,
        },
      })
    } catch {
      // Best-effort migration only.
    }
  }

  return {
    id: row.id,
    accessToken,
    refreshToken,
    expiresAt: row.expiresAt,
    tenantId: row.tenantId,
    tenantName: row.tenantName,
    grantedScopes: row.grantedScopes,
    tenantIsDemo: row.tenantIsDemo ?? null,
    connectionGeneration: row.connectionGeneration ?? null,
    pinReleasedAt: row.pinReleasedAt ?? null,
    pinReleasedGeneration: row.pinReleasedGeneration ?? null,
    pinReleasedTenantId: row.pinReleasedTenantId ?? null,
  }
}

type StoredTokenWrite = {
  accessToken: string
  refreshToken: string | null
  expiresAt: Date
  tenantId: string
  tenantName: string | null
  grantedScopes: string | null
  tenantIsDemo: boolean | null
}

/**
 * The row to write, for the ONE binding state named.
 *
 * The markers are a separate argument rather than fields of `StoredTokenWrite` on purpose: the two
 * writers answer them differently and neither answer is a default. A binding MINTS a generation and
 * ENDS any release, because a consent is a new connection and it writes a pin. A refresh CARRIES BOTH
 * FORWARD unchanged, because a refresh is the same connection continuing and learns nothing about its
 * pin. Folding them into the payload would let a future writer inherit whichever answer happened to be
 * lying around, and the whole value of these markers is that each means exactly one thing.
 */
function storedTokenRow(params: StoredTokenWrite, markers: XeroStoredBinding) {
  return {
    connector: XERO_CONNECTOR,
    accessToken: encryptSecret(params.accessToken),
    refreshToken: params.refreshToken ? encryptSecret(params.refreshToken) : null,
    expiresAt: params.expiresAt,
    tenantId: params.tenantId,
    tenantName: params.tenantName,
    grantedScopes: params.grantedScopes,
    tenantIsDemo: params.tenantIsDemo,
    connectionGeneration: markers.connectionGeneration,
    pinReleasedAt: markers.pinReleasedAt,
    pinReleasedGeneration: markers.pinReleasedGeneration,
    pinReleasedTenantId: markers.pinReleasedTenantId,
  }
}

/** A new connection generation. One per binding, and never reused. */
function newConnectionGeneration(): string {
  return crypto.randomUUID()
}

/**
 * Write a REFRESHED token — and only while the row still names the organisation it was refreshed for
 * (o3d-9tbz r4).
 *
 * THE RACE THIS CLOSES. Round 3 made the BINDING atomic, so of two consents only one leaves a pin and a
 * token behind. The refresh path went straight round it. A refresh is a long round trip to Xero that
 * began by READING the token row; by the time it comes back to write, an operator may have disconnected
 * and re-consented to a different organisation, and that binding may already have committed. An upsert
 * keyed on `connector` alone has no idea any of that happened: it overwrites the winner's token with the
 * old organisation's. The instance is then bound to one organisation by its PIN and to another by its
 * TOKEN — the exact split round 3 closed, reached through a different door, and the one that decides
 * where invoices are actually posted is the token.
 *
 * WHAT MAKES IT SAFE is again not a check in this process — a check would sit on the wrong side of the
 * same window. The organisation is put in the WHERE clause, so the database evaluates it AT THE WRITE:
 *
 *     UPDATE accounting_tokens SET ... WHERE connector = 'xero' AND tenant_id = <the one we refreshed>
 *
 * If a rebinding has already committed, the predicate no longer matches and nothing is written. If the
 * rebinding is still IN FLIGHT, this statement waits on its row lock rather than racing it, and under
 * READ COMMITTED Postgres re-evaluates the predicate against the row the winner committed — so the
 * outcome is the same whichever order the two arrive in. `updateMany` rather than `update` because a
 * miss must be an ANSWER (count 0) rather than an exception to classify; round 3 already paid for the
 * lesson that catching the wrong P-code reports the wrong cause.
 *
 * IT ALSO STOPS A REFRESH RESURRECTING A DISCONNECTED CONNECTION. The upsert's `create` branch would
 * re-insert a token row that `disconnect()` had just deleted, quietly reconnecting an instance to the
 * organisation an operator had just detached it from. There is no create branch here at all.
 *
 * A TENANT IS NOT A CONNECTION (o3d-9tbz r5). The organisation alone does not distinguish two
 * GENERATIONS of a connection to the SAME organisation, and that is the ordinary case here rather than
 * an exotic one: Xero re-creates the Demo company roughly every 28 days and the rig is disconnected and
 * reconnected by hand when it does, and an operator who re-consents to widen the granted scopes does the
 * same thing without the disconnect. A refresh in flight across either of those matches `connector +
 * tenantId` perfectly well and writes — replacing the new connection's tokens with a retired chain,
 * reverting `grantedScopes` to the narrower grant that was just widened, and reverting `tenantIsDemo`,
 * which under XERO_REQUIRE_DEMO_ORG turns a verified connection back into an unverified one and halts
 * every sync until somebody reconnects.
 *
 * So the GENERATION is in the predicate too. It is the marker that actually decides both cases: a binding
 * mints a fresh one every time, on the INSERT after a disconnect and on the in-place UPDATE of a
 * re-consent alike, so the value this refresh read is gone the moment anything rebinds. `id` is a second
 * anchor rather than a load-bearing one — it is redundant while every binding mints a generation, and
 * measurably so: removing it alone fails no test. It is kept because it costs nothing in the same
 * statement and it fails CLOSED, so a future writer that replaces this row without minting a generation
 * is refused rather than silently overwritten. Four facts, one statement, all evaluated by the database
 * at the write.
 *
 * ORDINARY REFRESH IS UNTOUCHED: the row it read is the row that is there, with the tenant and the
 * generation it read, the predicate matches, one row is updated. Returning false means only that this
 * token is stale — the caller fails THIS call and the next one reads the new binding.
 */
async function storeRefreshedToken(previous: StoredAccountingToken, params: StoredTokenWrite): Promise<boolean> {
  const { count } = await db.accountingToken.updateMany({
    where: {
      connector: XERO_CONNECTOR,
      tenantId: params.tenantId,
      id: previous.id,
      connectionGeneration: previous.connectionGeneration,
      // The release is in the predicate for the same reason the generation is, and it catches something
      // the generation cannot: a release does NOT rebind, so it leaves the id, the tenant and the
      // generation exactly as this refresh read them (r6). A refresh that began before
      // `--clear-tenant-pin` would otherwise write its own "not released" back over the row and re-arm
      // the missing-pin halt roughly half an hour after an operator performed the documented recovery
      // correctly — a refusal manufactured by the fix, aimed at somebody who did the right thing.
      pinReleasedAt: previous.pinReleasedAt,
      // ...and the receipt's two halves with it (r7). They move only when `pinReleasedAt` moves, so
      // comparing them adds no new way for an ordinary refresh to miss; what it adds is that a refresh
      // can never be the writer that separates a receipt from the state it describes.
      pinReleasedGeneration: previous.pinReleasedGeneration,
      pinReleasedTenantId: previous.pinReleasedTenantId,
    },
    // A refresh is the same connection continuing, so it carries the markers it read rather than minting
    // or clearing them. Writing a new generation here would make every refresh look like a rebinding to
    // the next refresh in flight and re-open that hole from the other side; clearing the release would
    // undo a recovery a refresh knows nothing about.
    data: storedTokenRow(params, {
      connectionGeneration: previous.connectionGeneration,
      pinReleasedAt: previous.pinReleasedAt,
      pinReleasedGeneration: previous.pinReleasedGeneration,
      pinReleasedTenantId: previous.pinReleasedTenantId,
    }),
  })
  return count > 0
}

/**
 * The PIN, and only the pin (o3d-9tbz r5).
 *
 * Deliberately not `getExpectedTenantId()`, which falls back to the stored token's own tenantId when no
 * pin is set. That fallback is right for the callback — an unpinned instance with a token should still
 * re-consent to its own organisation — and it is exactly wrong for asking whether the pin and the token
 * AGREE, because it makes them agree by construction. A question answered with one of its own inputs is
 * not a check.
 */
async function readPinnedTenantId(): Promise<string | null> {
  return await getSettingValue(XERO_EXPECTED_TENANT_KEY)
}

/**
 * The release witness, or null when this instance has no record of releasing a pin (o3d-9tbz r8).
 *
 * A value that is absent, blank or unparseable is all the same answer — no witness — because failing
 * open on a malformed one would make "put anything in that row" the exemption. The parsing lives in
 * tenant-guard.ts beside the check that uses it, so the format has exactly one owner.
 */
async function readReleaseWitness(): Promise<XeroReleaseWitness | null> {
  return parseXeroReleaseWitness(await getSettingValue(XERO_PIN_RELEASE_WITNESS_KEY))
}

/**
 * What the next consent must match: the pin, or the organisation an unpinned token already belongs to.
 *
 * THE TOKEN FALLBACK IS RIGHT, EXCEPT AFTER A RELEASE (o3d-9tbz r6). Falling back to the stored token's
 * own organisation is what keeps an unpinned instance re-consenting to itself. But the ~28-day Demo
 * reset re-creates the organisation with a NEW tenantId, so on the one path that exists to prepare for
 * that — `--clear-tenant-pin` — the fallback answered with the RETIRED tenantId and the reconnect was
 * refused as `pinned-not-offered`: a documented recovery that could not be completed, and the pin was
 * not even the thing refusing it. A release says, in the database and on purpose, that this instance is
 * waiting to be told which organisation it belongs to; the fallback is the one thing that must not
 * answer that question for it. Everything else still applies to the consent — the allow-list, the demo
 * requirement, and the refusal to guess between two organisations.
 */
async function getExpectedTenantId(): Promise<string | null> {
  const token = await db.accountingToken.findUnique({
    where: { connector: XERO_CONNECTOR },
    select: {
      tenantId: true, connectionGeneration: true,
      pinReleasedAt: true, pinReleasedGeneration: true, pinReleasedTenantId: true,
    },
  })
  const stored = await getSettingValue(XERO_EXPECTED_TENANT_KEY)
  if (stored) return stored
  if (!token) return null
  // The witness is read on this path too, and for the same reason the halt reads it: suspending the
  // fallback is a PRIVILEGE — it is what lets a consent name an organisation this instance has never
  // been bound to — so it is granted on exactly the evidence the exemption is granted on, never on a
  // weaker subset of it. A restored token row that carries a receipt gets neither.
  // Only a release that still DESCRIBES this row suspends the fallback (r7). The suspension is a
  // privilege — it is what lets a consent name an organisation this instance has never been bound to —
  // so it is granted on the same evidence the halt is, and by the same function, rather than on the
  // presence of a timestamp. A row whose receipt has come apart from it is refused by
  // `xeroMissingPinRefusal` anyway; answering with its own organisation here keeps the two consistent,
  // so a reconnect to the organisation the token names still repairs it.
  const verdict = xeroPinAbsenceVerdict({
    connectionGeneration: token.connectionGeneration ?? null,
    pinReleasedAt: token.pinReleasedAt ?? null,
    pinReleasedGeneration: token.pinReleasedGeneration ?? null,
    pinReleasedTenantId: token.pinReleasedTenantId ?? null,
  }, token.tenantId, await readReleaseWitness())
  if (verdict === 'released') return null
  return token.tenantId ?? null
}

/**
 * Bind this instance to ONE Xero organisation — token row and pin — atomically (o3d-9tbz r3).
 *
 * THE RACE. Everything upstream of here is a check against a SNAPSHOT: `getExpectedTenantId()` reads the
 * pin, `selectXeroTenant` decides against it, and the write happens later. Two OAuth callbacks in flight
 * at once — an operator who double-clicks Connect, two operators connecting at the same time, a browser
 * that replays the redirect — both read "no pin" on a fresh database, both pass every check, and the
 * second one's write lands on top of the first. The pin is the ONLY thing that makes a later consent to
 * a different organisation refuse, so a race that rewrites it does not trip the guard, it removes it.
 * That is the same shape as the incident this branch exists for: the rig invoiced into the live ledger
 * because nothing had bound it to Demo first.
 *
 * WHAT MAKES IT ATOMIC is not a check. `settings.key` is a PRIMARY KEY, so of two concurrent INSERTs of
 * `xero_expected_tenant_id` the database blocks the second until the first commits and then rejects it
 * (P2002). No amount of read-then-write in this process can do that, because the window being closed is
 * between the read and the write. The pin is therefore INSERTed first inside the transaction and the
 * token row written after it: the loser's INSERT fails, the transaction rolls back, and its token never
 * reaches the database at all — which is what lets the refusal say "nothing was stored" truthfully.
 *
 * A pin that already exists and names a DIFFERENT organisation is the same refusal by the other route:
 * the winner committed before this transaction started reading. Reconnecting to the SAME organisation —
 * the ordinary re-consent, and the one after a Demo reset — updates the pin and the token as before.
 *
 * `update` rather than "leave it alone" on the matching path is deliberate: it takes the row lock, so
 * two concurrent consents to the same organisation are serialised and the token row ends up wholly one
 * of them rather than a mixture.
 */
async function bindXeroTenant(params: {
  connection: XeroConnectionSummary
  token: StoredTokenWrite
}): Promise<{ ok: true; accountMappingReset?: Exclude<AccountMappingResetOutcome, { kind: 'none' }> } | { ok: false; error: string }> {
  const { connection, token } = params
  const pinValue = serializeSettingValue(XERO_EXPECTED_TENANT_KEY, token.tenantId)
  let accountMappingReset: AccountMappingResetOutcome = { kind: 'none' }

  try {
    await db.$transaction(async (tx) => {
      // o3d-6thk1: the account mapping belongs to ONE organisation, so a binding to a different one must
      // not inherit it. Serialised against in-flight postings and mapping saves by the same lock
      // saveXeroSettings takes (selection advisory lock first, then the mapping rows), acquired BEFORE the
      // binding rows: nothing that holds a mapping row ever waits for the pin or the token, so this adds
      // no edge to the pin, token, witness order. The previous organisation is read now because the token
      // upsert below overwrites the only other record of it. See account-mapping-rebind.ts.
      await lockAccountingMappingSelection(tx, 'xero')
      const previousOrganisation = await readPreviousMappingOrganisation(tx, XERO_CONNECTOR)
      // THE THREE ACQUISITIONS, THROUGH THE ONE ORDERING (o3d-2w2j). This transaction is interactive
      // — it reads, branches and throws between its writes — so the steps are thunks and the runner
      // awaits them in `ACCOUNTING_BINDING_ROW_ORDER`. The pin step must still be the one that throws
      // `XeroBindingRace`, and it is: the runner awaits each step, so a rejection from the pin
      // propagates out of the transaction with the token row never having been touched, which is what
      // lets the refusal say "nothing was stored" truthfully.
      await runOrderedAccountingBindingWrites({
        pin: async () => {
          const existing = await tx.setting.findUnique({ where: { key: XERO_EXPECTED_TENANT_KEY } })
          if (existing) {
            const pinned = deserializeSettingValue(XERO_EXPECTED_TENANT_KEY, existing.value)
            if (pinned !== token.tenantId) throw new XeroBindingRace(pinned)
            await tx.setting.update({ where: { key: XERO_EXPECTED_TENANT_KEY }, data: { value: pinValue } })
          } else {
            // The arbiter. Not an upsert: an upsert is exactly the check-then-write this must not be.
            //
            // The P2002 is caught HERE rather than around the whole transaction. The token upsert below has
            // unique constraints of its own, and a duplicate-key error from that statement means something
            // entirely different; treating any P2002 in this block as "another callback won the race" would
            // report the wrong cause with a remedy that does not fit it.
            try {
              await tx.setting.create({ data: { key: XERO_EXPECTED_TENANT_KEY, value: pinValue } })
            } catch (error) {
              if (!isUniqueViolation(error)) throw error
              throw new XeroBindingRace(null)
            }
          }
        },
        token: async () => {
          // A fresh generation, minted inside the transaction that establishes the binding. This is what
          // makes "the connection a refresh belongs to" a thing the database can compare, rather than
          // something only the tenant id stands in for — and it changes on the update path as well as the
          // insert path, because a re-consent to the same organisation is a new connection too (r5).
          // ...and no release: a binding writes a pin, so whatever release was outstanding is over. It is
          // cleared HERE, in the transaction that writes the pin, rather than by the recovery script, so the
          // exemption lasts exactly as long as the state it describes (r6).
          const data = storedTokenRow(token, {
            connectionGeneration: newConnectionGeneration(),
            pinReleasedAt: null,
            pinReleasedGeneration: null,
            pinReleasedTenantId: null,
          })
          await tx.accountingToken.upsert({ where: { connector: XERO_CONNECTOR }, create: data, update: data })
        },
        witness: async () => {
          // ...and the witness in `settings` goes with the receipt it corroborates, inside the same
          // transaction (r8). Both halves of a release are written together and cleared together; a writer
          // that cleared only one would leave the other to be read as evidence about a state that has ended,
          // which is the whole shape of r7 and r8.
          //
          // Since r9 this is no longer the only thing keeping that true, and it was never enough on its
          // own: the `setting.create`/`update` above ALSO fires the trigger that consumes the release
          // (20260819210000), because r7's "the receipt is consumed by the next binding" was a promise
          // about the pin that only this writer was keeping. Both statements are kept — this one is what a
          // reader of the binding sees, and they are idempotent with each other.
          await tx.setting.deleteMany({ where: { key: XERO_PIN_RELEASE_WITNESS_KEY } })
        },
      })
      accountMappingReset = await resetAccountMappingForOrganisationChange(tx, {
        previous: previousOrganisation,
        newTenantId: token.tenantId,
        connector: XERO_CONNECTOR,
      })
    })
    return accountMappingReset.kind !== 'none' ? { ok: true, accountMappingReset } : { ok: true }
  } catch (error) {
    if (!(error instanceof XeroBindingRace)) throw error
    const boundTo = await readBoundTenant(error.boundTenantId)

    // Losing the race to the SAME organisation is not a failure. An operator who double-clicks Connect
    // fires two callbacks for one consent; this instance ends up bound to exactly the organisation they
    // asked for, with a valid token, and the only thing discarded is a duplicate. Reporting that as an
    // error would put a refusal on the screen of somebody whose connection worked — and a guard that
    // cries wolf on the ordinary path is a guard that gets switched off, which is the failure mode this
    // whole branch exists to avoid.
    if (boundTo.tenantId === token.tenantId) return { ok: true }

    return { ok: false, error: xeroTenantBindingRaceMessage({ attempted: connection, boundTo }) }
  }
}

/**
 * A concurrent callback bound this instance first.
 *
 * `boundTenantId` is the pin this transaction READ when the winner had already committed, and null when
 * the unique index rejected the INSERT instead — in that case the winner's pin is only readable after
 * this transaction has rolled back, which is what `readBoundTenant` does.
 */
class XeroBindingRace extends Error {
  constructor(readonly boundTenantId: string | null) {
    super(`Xero tenant already bound${boundTenantId ? ` to ${boundTenantId}` : ''}`)
    this.name = 'XeroBindingRace'
  }
}

/**
 * Prisma's unique-constraint code, duck-typed.
 *
 * Deliberately not `instanceof Prisma.PrismaClientKnownRequestError`: the same duplicate key arrives as
 * a different class depending on which copy of the client raised it, and a test that cannot express "the
 * database rejected this INSERT" cannot test the only thing here that is load-bearing.
 */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002'
}

/** Who actually holds the binding now, named as well as we can name it, for the loser's message. */
async function readBoundTenant(knownTenantId: string | null): Promise<XeroConnectionSummary> {
  const row = await db.accountingToken.findUnique({
    where: { connector: XERO_CONNECTOR },
    select: { tenantId: true, tenantName: true },
  }).catch(() => null)
  const pinned = knownTenantId ?? (await getSettingValue(XERO_EXPECTED_TENANT_KEY)) ?? row?.tenantId ?? '(unknown)'
  return { tenantId: pinned, tenantName: row?.tenantId === pinned ? row.tenantName : null }
}

/**
 * Refusals are recorded as well as returned (o3d-9tbz). The incident this guards against was silent for
 * days; the redirect back to /sync carries the message, but only to whoever happens to be looking at the
 * browser at that moment. Best-effort: a logging failure must not turn a refusal into a 500.
 */
async function logTenantRefusal(reason: string, message: string): Promise<void> {
  try {
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'xero_connect_refused',
      level: 'ERROR',
      description: message,
      metadata: { connector: XERO_CONNECTOR, reason },
    })
  } catch {
    // Best-effort only.
  }
}

/**
 * Only warn once per offending tenant, so a blocked instance does not mint a notification per sync tick.
 * Reset on the first allowed read, so a later violation is announced again.
 */
let allowListWarnedTenantId: string | null = null

/**
 * The same once-only discipline for the WEAK-GUARD warning (o3d-9tbz r2).
 *
 * A server restricted by organisation NAME alone has no identity anchor — Xero names are neither unique
 * nor fixed — and that is worth saying, but it is a standing condition rather than an event, so saying it
 * on every sync tick would bury the notifications that mean something.
 */
let nameOnlyWarnedTenantId: string | null = null

/**
 * Say once that a NAME-only tenant guard is weaker than it looks (o3d-9tbz r2).
 *
 * Not a refusal: refusing would switch off the only tenant control the e2e rig currently has, and a
 * control nobody can use protects nothing. The warning names XERO_BLOCKED_TENANT_IDS, which is the one
 * remedy that survives the Demo company's ~28-day tenantId rotation without any maintenance.
 */
async function warnNameOnlyGuard(allowList: XeroTenantAllowList, tenantId: string): Promise<void> {
  if (!allowList.nameOnlyGuard || nameOnlyWarnedTenantId === tenantId) return
  nameOnlyWarnedTenantId = tenantId
  try {
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'xero_tenant_guard_name_only',
      level: 'WARNING',
      description: nameOnlyGuardWarning(allowList),
      metadata: { connector: XERO_CONNECTOR, tenantId },
    })
  } catch {
    // Best-effort only — a logging failure must not stop a sync that is otherwise permitted.
  }
}

/**
 * The env allow-list, enforced against the STORED token rather than the callback (o3d-9tbz).
 *
 * The callback check alone would not have stopped the o3d-t74p incident past its first minute: the
 * connection was established once and then every sync for days ran off the stored token. It is also the
 * only thing that catches a database restored from another environment with its Xero token still in it,
 * where no callback ever runs.
 */
async function storedTenantAllowed(token: StoredAccountingToken): Promise<boolean> {
  const allowList = readXeroTenantAllowList()
  const summary = storedSummary(token)
  // The pin is read HERE, on the path that decides whether a sync happens, because that is the only
  // place a split binding can be acted on. Nothing runs on deploy, and an instance that already has one
  // would otherwise go on syncing off the token forever (r5 finding 1).
  const [pinnedTenantId, releaseWitness] = await Promise.all([readPinnedTenantId(), readReleaseWitness()])
  const message = storedXeroConnectionRefusal(
    summary, allowList, pinnedTenantId, storedBinding(token), releaseWitness,
  )
  if (message === null) {
    allowListWarnedTenantId = null
    await warnNameOnlyGuard(allowList, token.tenantId)
    return true
  }

  if (allowListWarnedTenantId !== token.tenantId) {
    allowListWarnedTenantId = token.tenantId
    try {
      await logActivity({
        entityType: 'SYSTEM',
        tag: 'sync',
        action: 'xero_stored_tenant_refused',
        level: 'ERROR',
        description: message,
        metadata: { connector: XERO_CONNECTOR, tenantId: token.tenantId },
      })
      await notify({ type: 'error', title: 'Xero connection blocked', message, actionUrl: '/sync' })
    } catch {
      // Best-effort only — the refusal itself stands either way.
    }
  }
  return false
}

/**
 * Why the stored connection is unusable, when the reason is the env allow-list — or null.
 *
 * Every Xero call reports a missing token as "Not connected to Xero", which for an allow-list block is
 * true but useless: the operator sees a disconnection they cannot explain and a Test Connection that
 * complains about base currency. The api layer substitutes this message so the reason travels with the
 * failure instead of only into the notification.
 */
export async function getStoredTenantBlockReason(): Promise<string | null> {
  const [row, pinnedTenantId, releaseWitness] = await Promise.all([
    db.accountingToken.findUnique({
      where: { connector: XERO_CONNECTOR },
      select: {
        tenantId: true, tenantName: true, tenantIsDemo: true,
        connectionGeneration: true, pinReleasedAt: true,
        pinReleasedGeneration: true, pinReleasedTenantId: true,
      },
    }),
    readPinnedTenantId(),
    readReleaseWitness(),
  ])
  if (!row) return null
  return storedXeroConnectionRefusal(
    { tenantId: row.tenantId, tenantName: row.tenantName, isDemoCompany: row.tenantIsDemo ?? null },
    readXeroTenantAllowList(),
    pinnedTenantId,
    {
      connectionGeneration: row.connectionGeneration ?? null,
      pinReleasedAt: row.pinReleasedAt ?? null,
      pinReleasedGeneration: row.pinReleasedGeneration ?? null,
      pinReleasedTenantId: row.pinReleasedTenantId ?? null,
    },
    releaseWitness,
  )
}

/** The stored connection as the guard sees it — including what it knows about the organisation. */
function storedSummary(token: StoredAccountingToken): XeroConnectionSummary {
  return { tenantId: token.tenantId, tenantName: token.tenantName, isDemoCompany: token.tenantIsDemo }
}

/**
 * What the token row itself proves about its own binding (o3d-9tbz r6).
 *
 * Both markers are read from the row that was already fetched, so asking the question costs no extra
 * query on the sync path — which matters, because the question is asked on every single use of the
 * token.
 */
function storedBinding(token: StoredAccountingToken): XeroStoredBinding {
  return {
    connectionGeneration: token.connectionGeneration,
    pinReleasedAt: token.pinReleasedAt,
    pinReleasedGeneration: token.pinReleasedGeneration,
    pinReleasedTenantId: token.pinReleasedTenantId,
  }
}

/**
 * What GET /Organisation says about the organisation behind this token.
 *
 * One call, two answers, because the callback already made this call for the base currency and
 * `XERO_REQUIRE_DEMO_ORG` needs no second one (o3d-9tbz r3). Both fields are null when they could not be
 * read; for the demo flag that null is a refusal under that key, not a pass.
 */
type XeroOrganisationFacts = {
  baseCurrency: string | null
  isDemoCompany: boolean | null
  /** Set when the organisation read was NOT SENT because IMS's own shared Xero day budget refused it (spent or unreadable): the facts are then unknown for a reason that is not Xero's. */
  budgetRefusal?: { reason: 'budget-exhausted' | 'budget-unavailable'; waitMs: number }
}

/**
 * Is this a Xero DEMO organisation, according to Xero?
 *
 * `IsDemoCompany` is the authoritative field. `Class: "DEMO"` on the same object says the same thing and
 * is read as a second POSITIVE signal only — an unrecognised Class is not evidence either way, so it
 * yields null (unverified) rather than false. Only Xero explicitly saying `IsDemoCompany: false` earns
 * the "this is not a demo organisation" refusal, because that refusal tells the operator to go and pick
 * a different organisation and it must not be aimed at someone who already picked the right one.
 */
function readIsDemoCompany(organisation: Record<string, unknown>): boolean | null {
  if (typeof organisation.IsDemoCompany === 'boolean') return organisation.IsDemoCompany
  if (typeof organisation.Class === 'string' && organisation.Class.trim().toUpperCase() === 'DEMO') return true
  return null
}

/**
 * o3d-emus item 1. The connect-time base-currency decision, pure so it can be tested without a network:
 * null when the connection may proceed, otherwise the operator-facing refusal. The two refusals have
 * different remedies — "could not be read" is retry/reconnect, "does not match" is a settings problem —
 * so they are worded apart. A remote currency that is not a non-empty string is UNREADABLE, and an
 * unreadable currency never passes.
 */
export function xeroBaseCurrencyConnectRefusal(remote: string | null, imsBase: string | null | undefined): string | null {
  const ims = typeof imsBase === 'string' ? imsBase.trim().toUpperCase() : ''
  if (typeof remote !== 'string' || remote.trim() === '') {
    return 'Xero did not return the organisation base currency, so IMS cannot confirm it matches the IMS base currency. '
      + 'Nothing was connected; try again, and if it persists check the Xero organisation settings scope.'
  }
  if (ims === '') {
    return 'The IMS base currency could not be read, so it cannot be compared with the Xero organisation base currency. Nothing was connected.'
  }
  if (remote.trim().toUpperCase() !== ims) {
    return `Xero organisation base currency (${remote.trim().toUpperCase()}) must match the IMS base currency (${ims}).`
  }
  return null
}

/**
 * The connect-time refusal when IMS's own shared Xero day budget would not let the organisation read go out. The cause is IMS's count, not Xero's
 * answer and not the organisation: "try again" only helps after the reset time, and "check the scope" or "pick a demo organisation" would send the
 * operator the wrong way. Nothing was connected (fails closed). Pure, so it can be tested without a network.
 */
export function xeroBudgetConnectRefusal(refusal: { reason: 'budget-exhausted' | 'budget-unavailable'; waitMs: number }, now: Date = new Date()): string {
  if (refusal.reason === 'budget-unavailable') {
    return 'IMS could not read its shared Xero daily call count, so it did not contact Xero (it never sends when it cannot count). Nothing was connected; try again in a few minutes.'
  }
  const resetAt = new Date(now.getTime() + Math.max(0, refusal.waitMs))
  return 'The daily Xero call limit for this organisation is used up (IMS counts every call it makes across all its processes in a rolling 24 hours), '
    + `so IMS did not contact Xero. Nothing was connected; try again after about ${resetAt.toISOString().slice(0, 16).replace('T', ' ')} UTC.`
}

async function fetchOrganisationFacts(accessToken: string, tenantId: string): Promise<XeroOrganisationFacts> {
  const unknown: XeroOrganisationFacts = { baseCurrency: null, isDemoCompany: null }
  // Xero counts this read against the organisation's 1,000 per rolling 24 hours like every other call, so it spends a slot of the shared budget first.
  // A spent or unreadable budget yields "unknown" WITH its own cause, so the connect decision refuses with the right message (the day limit, not the base currency or the demo check).
  const reservation = await reserveSharedXeroCallForDirectRead(tenantId)
  if (!reservation.ok) return { ...unknown, budgetRefusal: { reason: reservation.reason, waitMs: reservation.waitMs } }
  const res = await connectorFetch(XERO_ORGANISATION_URL, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Xero-Tenant-Id': tenantId,
      'Accept': 'application/json',
    },
  }, { connectorName: 'Xero' })
  if (!res.ok) return unknown
  const data = await res.json() as Record<string, unknown> | null
  if (!data || typeof data !== 'object') return unknown
  const organisations =
    (Array.isArray(data.Organisations) ? data.Organisations : null)
    ?? (Array.isArray(data.Organisation) ? data.Organisation : null)
    ?? []
  const first = organisations[0]
  if (!first || typeof first !== 'object') return unknown
  const record = first as Record<string, unknown>
  const baseCurrency = record.BaseCurrency
  return {
    baseCurrency: typeof baseCurrency === 'string' && baseCurrency ? baseCurrency.toUpperCase() : null,
    isDemoCompany: readIsDemoCompany(record),
  }
}

async function logRefreshFailure(reason: string): Promise<void> {
  await logActivity({
    entityType: 'SYSTEM',
    tag: 'sync',
    action: 'xero_refresh_failed',
    level: 'ERROR',
    description: reason,
  })
  await notify({
    type: 'error',
    title: 'Xero connection needs attention',
    message: reason,
    actionUrl: '/sync',
  })
}

/**
 * A refreshed token was thrown away because it was no longer this instance's organisation (o3d-9tbz r4).
 *
 * Deliberately NOT logRefreshFailure: that one notifies, and this is not a failure anybody needs to act
 * on. It is still recorded, because "a sync failed once, at the moment somebody rebound the connector"
 * is otherwise an unexplainable blip in the activity log.
 */
async function logStaleRefreshDiscarded(token: StoredAccountingToken): Promise<void> {
  try {
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'xero_refresh_discarded',
      level: 'WARNING',
      description:
        `A Xero token refresh for ${token.tenantName ?? token.tenantId} was discarded: this instance is `
        + 'no longer connected to that organisation. Nothing was overwritten.',
      metadata: { connector: XERO_CONNECTOR, tenantId: token.tenantId },
    })
  } catch {
    // Best-effort only.
  }
}

/**
 * Get a valid access token. Auto-refreshes if expired.
 * Returns null if not connected.
 */
/**
 * What a Xero request is built from: the access token, the organisation it is addressed to, and the
 * connection generation of the token row both came from (o3d-llyw — the settlement probe's connection
 * binding reads the generation off each response; see `XeroResponse.connectionGeneration`).
 */
export type XeroAccessGrant = { accessToken: string; tenantId: string; connectionGeneration: string | null }

/** #1132 LOW-7: the organisation the stored Xero connection is for, read from the token row alone (no decryption, no refresh), or null. */
export async function getStoredXeroTenantId(): Promise<string | null> {
  const row = await db.accountingToken.findUnique({ where: { connector: XERO_CONNECTOR }, select: { tenantId: true } })
  return row?.tenantId ?? null
}

export async function getAccessToken(): Promise<XeroAccessGrant | null> {
  const token = await readStoredToken()
  if (!token) return null
  if (!(await storedTenantAllowed(token))) return null

  if (token.expiresAt < new Date(Date.now() + REFRESH_EARLY_MS)) {
    const refreshed = await refreshToken()
    if (!refreshed) return null
    return { accessToken: refreshed.accessToken, tenantId: refreshed.tenantId, connectionGeneration: refreshed.connectionGeneration }
  }

  return { accessToken: token.accessToken, tenantId: token.tenantId, connectionGeneration: token.connectionGeneration }
}

/**
 * Build the Xero authorization URL. The user's browser is redirected here.
 *
 * SECURITY: generates a random `state` parameter bound to the initiating user
 * and persists it server-side with a short TTL. The callback MUST re-verify
 * the returned state via `consumeXeroOAuthState` before exchanging the code,
 * preventing CSRF / mix-up attacks on the Xero tenant binding.
 */
export async function getAuthorizationUrl(
  clientId: string,
  redirectUri: string,
  initiatorUserId: string,
  returnPath?: string,
): Promise<string> {
  const state = crypto.randomUUID()
  const payload: OAuthStatePayload = {
    initiatorUserId,
    returnPath: returnPath && returnPath.startsWith('/') ? returnPath : null,
  }
  await setAuthToken(`${XERO_OAUTH_STATE_PREFIX}${state}`, JSON.stringify(payload), XERO_OAUTH_STATE_TTL_MS)
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: XERO_SCOPE_STRING,
    state,
  })
  return `${XERO_AUTHORIZE_URL}?${params.toString()}`
}

/**
 * Validate and consume a previously issued Xero OAuth state token.
 * Returns the initiating user ID on success, or null if the state is missing,
 * expired, or already consumed. Tokens are single-use.
 */
export async function consumeXeroOAuthState(state: string): Promise<OAuthStatePayload | null> {
  if (!state) return null
  const value = await consumeAuthToken(`${XERO_OAUTH_STATE_PREFIX}${state}`)
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Partial<OAuthStatePayload>
    if (typeof parsed.initiatorUserId !== 'string' || !parsed.initiatorUserId) return null
    return {
      initiatorUserId: parsed.initiatorUserId,
      returnPath: typeof parsed.returnPath === 'string' && parsed.returnPath.startsWith('/') ? parsed.returnPath : null,
    }
  } catch {
    return { initiatorUserId: value, returnPath: null }
  }
}

/**
 * Exchange an authorization code for tokens (called from /api/accounting/callback).
 */
export async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
): Promise<{ success: boolean; tenantName?: string; error?: string; accountMappingResetNotice?: string }> {
  try {
    const [clientId, clientSecret] = await Promise.all([
      getSettingValue('xero_client_id'),
      getSettingValue('xero_client_secret'),
    ])

    if (!clientId || !clientSecret) {
      return { success: false, error: 'Missing Xero credentials' }
    }

    const basicAuth = buildBasicAuth(clientId, clientSecret)
    const tokenRes = await connectorFetch(XERO_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }),
    }, { connectorName: 'Xero' })

    if (!tokenRes.ok) {
      const err = await tokenRes.text()
      return { success: false, error: `Token exchange failed: ${describeUpstreamBody(err)}` }
    }

    const tokenData: TokenResponse = await tokenRes.json()

    // Fetch tenant (organisation) info
    const connRes = await connectorFetch(XERO_CONNECTIONS_URL, {
      headers: { 'Authorization': `Bearer ${tokenData.access_token}` },
    }, { connectorName: 'Xero' })

    if (!connRes.ok) {
      const connErr = await connRes.text().catch(() => '')
      return { success: false, error: `Failed to fetch Xero connections (HTTP ${connRes.status}): ${describeUpstreamBody(connErr)}` }
    }

    // A revoked authorisation answers 200 with an EMPTY ARRAY rather than an error, so "no organisations"
    // is a body shape, not a status code. Anything that is not an array is treated the same way: an
    // unexpected body must not reach .filter() as a crash.
    const connectionsBody: unknown = await connRes.json()
    const connections: XeroConnection[] = Array.isArray(connectionsBody) ? connectionsBody as XeroConnection[] : []

    const expectedTenantId = await getExpectedTenantId()
    const allowList = readXeroTenantAllowList()
    const choice = selectXeroTenant({ connections, expectedTenantId, allowList })
    if (!choice.ok) {
      await logTenantRefusal(choice.reason, choice.error)
      return { success: false, error: choice.error }
    }
    const conn = choice.connection
    // The moment the operator is actually watching, and the moment a name-only guard binds a ledger.
    await warnNameOnlyGuard(allowList, conn.tenantId)

    const [organisation, imsBaseCurrency] = await Promise.all([
      fetchOrganisationFacts(tokenData.access_token, conn.tenantId),
      getBaseCurrencyCode(),
    ])

    // IMS's own day budget refused the organisation read: say so, before the demo and currency verdicts (which would blame the organisation or the scope).
    // Not a tenant-guard refusal, so it is not logged as one. Still fails closed: nothing is bound.
    if (organisation.budgetRefusal) return { success: false, error: xeroBudgetConnectRefusal(organisation.budgetRefusal) }

    // The demo requirement is answered BEFORE the currency comparison. A rig pointed at a live
    // organisation whose base currency happens to match would otherwise sail past, and one whose
    // currency differs would be told about currencies when the real problem is the ledger it is about
    // to invoice into (o3d-9tbz r3).
    const demoVerdict = xeroDemoOrgVerdict(allowList, organisation.isDemoCompany)
    if (demoVerdict === 'not-demo' || demoVerdict === 'unverified') {
      const error = demoOrgConnectRefusal({ tenantId: conn.tenantId, tenantName: conn.tenantName }, demoVerdict)
      await logTenantRefusal(demoVerdict === 'not-demo' ? 'not-demo-org' : 'demo-unverified', error)
      return { success: false, error }
    }

    // o3d-emus item 1: FAIL CLOSED. "Could not read the base currency" is not "the currency matches" —
    // the old truthy-only test let a null (non-OK, malformed or empty organisation response) bind the
    // tenant. The verified currency is deliberately NOT persisted (deferred, owner decision C6).
    const currencyRefusal = xeroBaseCurrencyConnectRefusal(organisation.baseCurrency, imsBaseCurrency)
    if (currencyRefusal !== null) return { success: false, error: currencyRefusal }

    const expiresAt = new Date(Date.now() + tokenData.expires_in * 1000)
    // ONE write, and the database decides who wins it. Storing the token and pinning the tenant used to
    // be two statements, so a concurrent callback could interleave them and leave a token for one
    // organisation pinned to another — a binding that no longer names the ledger the syncs use.
    const bound = await bindXeroTenant({
      connection: { tenantId: conn.tenantId, tenantName: conn.tenantName },
      token: {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token ?? null,
        expiresAt,
        tenantId: conn.tenantId,
        tenantName: conn.tenantName,
        // What was actually GRANTED, which is not necessarily what we asked for: the operator can decline
        // individual scopes on the consent screen, and Xero says so here rather than at the failing call.
        // Read from the response field OR the access-token JWT claim — the top-level field is not
        // guaranteed, and taking null from its absence would leave validation off on a fresh reconnect.
        grantedScopes: scopesFromTokenResponse(tokenData),
        // Recorded whether or not XERO_REQUIRE_DEMO_ORG is set today, so switching the key on does not
        // require a reconnect on an instance that was already connected to a demo organisation.
        tenantIsDemo: organisation.isDemoCompany,
      },
    })
    if (!bound.ok) {
      await logTenantRefusal('binding-race', bound.error)
      return { success: false, error: bound.error }
    }

    // o3d-6thk1: the binding cleared an account mapping that described a DIFFERENT organisation. Said to
    // whoever is watching the callback AND recorded, because the redirect only reaches the browser that
    // happens to be open. Best-effort: a logging failure must not turn a completed binding into a 500.
    let accountMappingResetNotice: string | undefined
    if (bound.accountMappingReset) {
      accountMappingResetNotice = xeroAccountMappingResetMessage({ tenantName: conn.tenantName, outcome: bound.accountMappingReset })
      try {
        await logActivity({
          entityType: 'SYSTEM',
          tag: 'sync',
          action: bound.accountMappingReset.kind === 'cleared' ? 'xero_account_mapping_reset' : 'xero_account_mapping_unconfirmed',
          level: 'WARNING',
          description: accountMappingResetNotice,
          metadata: {
            connector: XERO_CONNECTOR,
            previousTenantId: bound.accountMappingReset.previous.tenantId,
            previousBasis: bound.accountMappingReset.previous.basis,
            newTenantId: conn.tenantId,
            clearedKeys: bound.accountMappingReset.kind === 'cleared' ? bound.accountMappingReset.clearedKeys : [],
            keptKeys: bound.accountMappingReset.kind === 'unconfirmed' ? bound.accountMappingReset.keptKeys : [],
            taxRatesCleared: bound.accountMappingReset.kind === 'cleared' ? bound.accountMappingReset.taxRatesCleared : 0,
            chartRowsCleared: bound.accountMappingReset.kind === 'cleared' ? bound.accountMappingReset.chartRowsCleared : 0,
            syncWasEnabled: bound.accountMappingReset.syncWasEnabled,
          },
        })
      } catch {
        // Best-effort only.
      }
    }

    return { success: true, tenantName: conn.tenantName, ...(accountMappingResetNotice ? { accountMappingResetNotice } : {}) }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

/**
 * Refresh the access token using the refresh_token grant.
 */
export async function refreshToken(): Promise<XeroAccessGrant | null> {
  if (refreshInFlight) return refreshInFlight

  refreshInFlight = (async () => {
    const token = await readStoredToken()
    if (!token?.refreshToken) return null
    if (!(await storedTenantAllowed(token))) return null

    if (token.expiresAt >= new Date(Date.now() + REFRESH_EARLY_MS)) {
      return { accessToken: token.accessToken, tenantId: token.tenantId, connectionGeneration: token.connectionGeneration }
    }

    const [clientId, clientSecret] = await Promise.all([
      getSettingValue('xero_client_id'),
      getSettingValue('xero_client_secret'),
    ])

    if (!clientId || !clientSecret) {
      await logRefreshFailure('Xero token refresh failed because client credentials are missing.')
      return null
    }

    try {
      const res = await connectorFetch(XERO_TOKEN_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${buildBasicAuth(clientId, clientSecret)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: token.refreshToken,
        }),
      }, { connectorName: 'Xero' })

      if (!res.ok) {
        const errorBody = await res.text().catch(() => '')
        await logRefreshFailure(`Xero token refresh failed (HTTP ${res.status}): ${describeUpstreamBody(errorBody) || 'Unknown error'}`)
        return null
      }

      const data: TokenResponse = await res.json()
      const expiresAt = new Date(Date.now() + data.expires_in * 1000)

      const stored = await storeRefreshedToken(token, {
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? token.refreshToken,
        expiresAt,
        tenantId: token.tenantId,
        tenantName: token.tenantName,
        // A refresh CANNOT widen a grant — it returns the scopes the original consent carried. Keeping
        // the stored value when the response says nothing is therefore right; overwriting it with null
        // would silently turn a known-deficient grant back into "unknown", which validation lets through.
        // It is also how a pre-existing connection FILLS IN its record without a reconnect: the JWT
        // fallback reads the grant off the new access token.
        grantedScopes: scopesFromTokenResponse(data) ?? token.grantedScopes,
        // A refresh talks only to the identity endpoint — it learns nothing new about the organisation,
        // so carry the recorded demo status forward. Overwriting it with null would turn a connection
        // this instance HAS verified back into an unverified one at the next token expiry, and under
        // XERO_REQUIRE_DEMO_ORG that is an outage roughly every 30 minutes.
        tenantIsDemo: token.tenantIsDemo,
      })
      if (!stored) {
        // The binding moved underneath this refresh. Not an outage and not the operator's problem: the
        // instance is connected, to the organisation they just chose, with that organisation's own
        // token. Recorded rather than notified for exactly that reason — "Xero connection needs
        // attention" would be a false alarm, and a guard that cries wolf gets switched off.
        await logStaleRefreshDiscarded(token)
        return null
      }

      // The refresh UPDATE is conditioned on this row's generation (storeRefreshedToken), so the new
      // token belongs to the same consent: its generation is carried, not re-read.
      return { accessToken: data.access_token, tenantId: token.tenantId, connectionGeneration: token.connectionGeneration }
    } catch (error) {
      await logRefreshFailure(`Xero token refresh failed: ${String(error)}`)
      return null
    }
  })()

  try {
    return await refreshInFlight
  } finally {
    refreshInFlight = null
  }
}

/**
 * Disconnect from Xero — clears the stored token and every id that token resolved.
 *
 * The accounting*Id columns are connector-agnostic: they hold ids belonging to whichever accounting
 * connector is connected. Left behind, a Xero ContactID/ItemID is read straight back by the
 * different connector's code path (or by a reconnect to a DIFFERENT Xero org) as if it were its own —
 * the lookups short-circuit on a stored id precisely so they never re-verify it. That was a live bug
 * before the item column gave it a second column to leak (o3d-3nc).
 */
/**
 * THE TENANT-SWITCH LIFECYCLE (o3d-9kek r3 finding 1), which this function defines.
 *
 * Disconnect deliberately does NOT clear the external ids on documents — purchase_invoices
 * .accounting_invoice_id, sales_orders.accounting_invoice_id and the rest. They are financial
 * evidence: the only local record of which ledger document a bill or invoice became, and the
 * anchor every later correction and payment posts against. Cached LOOKUP ids (contacts, items) are
 * different — they are a performance cache with an authoritative source, so they are cleared.
 *
 * That retention is exactly why the ids are namespaced. Each stored bill id carries the
 * "<connector>:<tenantId>" of the connection that issued it, and uniqueness is enforced over the
 * PAIR, so:
 *
 *   1. DISCONNECT — token and pin go, ids stay. Nothing can be attributed: with no active
 *      provenance the repair sweep does nothing at all and the back-reference writers refuse.
 *   2. RECONNECT TO THE SAME tenant — the provenance matches again and everything resumes
 *      exactly where it was. Nothing was destroyed to make the switch possible.
 *   3. RECONNECT TO A DIFFERENT ONE — the new connection has a new provenance. Every old id is in
 *      a foreign namespace: it is not a uniqueness conflict, it is not "already linked" (a document
 *      linked in the old org reads as unlinked here and can post afresh), and old sync rows are
 *      invisible to the sweep because their stored provenance no longer matches.
 *
 * The pin (the *_EXPECTED_* setting) is what makes step 3 deliberate rather than accidental:
 * re-authorising to a different organisation while still connected is refused, and only an explicit
 * disconnect clears the pin.
 *
 * WHY A TENANT SWITCH NEEDS NO FURTHER GUARD (o3d-9kek r4 finding 1, verified rather than assumed).
 * A per-tenant INTEGER id would be unsafe here: tenant B routinely issues id "42", so a retired
 * tenant-A bill holding "42" would be confused with it by every consumer that reads a naked
 * accountingInvoiceId.
 *
 * Xero ids are GUIDs, and that is what removes the exposure, not the namespace column. The poller
 * here builds its match set FROM XERO (`invoiceById` keyed on InvoiceID, then
 * `accountingInvoiceId: { in: [...] }`), so a retired org's GUID cannot appear in it: no two Xero
 * organisations ever issue the same InvoiceID. A stale GUID therefore matches nothing and resolves
 * nothing — the failure mode is a loud 404 on the next post, not a payment settling the wrong
 * invoice. Checked: payment-poller.ts, payment-reconcile.ts and the sync-processor's update paths
 * all key on ids that came back from Xero within the current tenant.
 *
 * The residual this note used to describe — `connections[0]` when the pin is absent, so a
 * post-disconnect reconnect could silently land on a different organisation — is GONE as of o3d-9tbz.
 * Clearing the pin here now means the next consent must be unambiguous by itself: one organisation
 * offered, or an allow-list that narrows it to one, or IMS refuses and asks.
 *
 * ONE TRANSACTION, and that is load-bearing beyond atomicity (o3d-9tbz r6): because the token row and
 * the pin go together, a token row that still carries its binding marker while the pin is gone proves
 * the pin was removed by something that is not this function — which is exactly what
 * `xeroMissingPinRefusal` reads it as. Splitting these two statements would make a deleted pin
 * indistinguishable from an interrupted disconnect and re-open the hole from inside IMS.
 *
 * AND THE ORDER INSIDE IT IS NOT DECIDED HERE AT ALL (o3d-2w2j). It comes from
 * `orderedAccountingBindingWrites`, which is the one place the canonical order — pin, token row,
 * witness — is written down, and which every writer of more than one binding row now calls:
 * `bindXeroTenant` above, this function, `xeroPinEstablishmentStatements` for the raw-SQL writers. This function used to take the token row FIRST, which is a lock-ordering
 * inversion: a disconnect and a concurrent consent each held the row the other needed next, and
 * Postgres resolves that by killing one of them as a deadlock. Nothing about the pin/receipt/witness
 * logic depended on the old order — atomicity is what this transaction is for — but the auth path is
 * what an operator reaches for when they are already mid-incident, so it is the last place to leave a
 * liveness hazard.
 *
 * The FIRST fix reordered the statements and left a comment asking the next writer to remember. Writers had
 * already failed to remember, which is why the order now lives in a function that returns the statements in it
 * rather than in prose beside them. `resetDatabase` is the one writer that stays hand-ordered, and
 * deliberately: it deletes whole TABLES rather than the named rows of one binding, so there is nothing
 * for this helper to key on — it has its own argument under o3d-9tbz r7 and its own test.
 */
export async function disconnect(): Promise<void> {
  await db.$transaction([
    // ORDERED BY THE HELPER, NOT BY THE ORDER THEY ARE WRITTEN HERE (o3d-2w2j). Prisma promises are
    // lazy, so nothing has run when this object is built and the array `$transaction` receives is the
    // canonical sequence whatever order the properties are spelt in. That is the difference between a
    // rule and a habit: a future editor who moves these lines around cannot change the acquisition
    // order, because they are not what decides it.
    ...orderedAccountingBindingWrites({
      pin: db.setting.deleteMany({ where: { key: XERO_EXPECTED_TENANT_KEY } }),
      token: db.accountingToken.deleteMany({ where: { connector: XERO_CONNECTOR } }),
      // The release witness goes with them (r8): a disconnect ends the binding, and a witness left
      // behind would be a half-receipt waiting for a token row to corroborate.
      witness: db.setting.deleteMany({ where: { key: XERO_PIN_RELEASE_WITNESS_KEY } }),
    }),
    db.customer.updateMany({
      where: { accountingContactId: { not: null } },
      data: { accountingContactId: null, accountingContactProvenance: null },
    }),
    db.supplier.updateMany({
      where: { accountingContactId: { not: null } },
      data: { accountingContactId: null, accountingContactProvenance: null },
    }),
    db.product.updateMany({
      where: { accountingItemId: { not: null } },
      data: { accountingItemId: null, accountingItemProvenance: null },
    }),
  ])
  // Drop cached reference data too (o3d-e2j) — the next connection is a different org and must not read
  // this one's tax rates / base currency.
  clearXeroReferenceCache()
}

/**
 * Is Xero connected — meaning USABLE, not merely "a token row exists" (o3d-9tbz).
 *
 * This used to answer `connected: true` for the presence of a row alone, so an instance whose stored
 * tenant the allow-list forbids reported a healthy green connection on /sync while every single sync
 * failed. That is the worst possible reading: the one screen an operator checks to find out whether
 * Xero is working told them it was, and the real reason sat in a notification they had to go and find.
 *
 * A blocked connection is therefore NOT connected, and carries the reason with it.
 *
 * `hasStoredToken` is load-bearing and separate from `connected`: the refusal text tells the operator
 * to "disconnect Xero on /sync", and /sync only offers a Disconnect button when there is something to
 * disconnect. Collapsing the blocked state into a plain `connected: false` would hide that button and
 * make the remedy unperformable — the operator would be told to press something that is not there.
 *
 * Deliberately uses the PURE allow-list check rather than `storedTenantAllowed`: this runs on every
 * render of /sync, onboarding and settings, and a read that mints an activity row and a notification
 * per page view would bury the one notification that matters.
 */
export async function isConnected(): Promise<{
  connected: boolean
  tenantName?: string
  blockedReason?: string
  hasStoredToken?: boolean
}> {
  const token = await readStoredToken()
  if (!token) return { connected: false }

  const [pinnedTenantId, releaseWitness] = await Promise.all([readPinnedTenantId(), readReleaseWitness()])
  const blockedReason = storedXeroConnectionRefusal(
    storedSummary(token), readXeroTenantAllowList(), pinnedTenantId, storedBinding(token), releaseWitness,
  )
  if (blockedReason !== null) {
    return {
      connected: false,
      hasStoredToken: true,
      tenantName: token.tenantName ?? undefined,
      blockedReason,
    }
  }

  return { connected: true, tenantName: token.tenantName ?? undefined, hasStoredToken: true }
}

/**
 * The scopes this connection was actually GRANTED, or null when that was never recorded (o3d-g2i).
 *
 * The null is load-bearing and must be passed through rather than defaulted to []: a token stored before
 * the grant was recorded knows nothing about its own scopes, and treating that as "granted nothing" would
 * block every scope-dependent sync on every installation the moment this shipped. Unknown means "let Xero
 * answer"; only a grant we have read and found wanting stops anything.
 */
export async function getGrantedScopes(): Promise<string[] | null> {
  const token = await readStoredToken()
  if (!token) return null
  return parseGrantedScopes(token.grantedScopes)
}
