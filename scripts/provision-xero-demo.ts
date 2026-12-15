/**
 * Rebuild a Xero Demo company to the state the full-chain e2e suite needs
 * (o3d-lgo.9): currencies, GL accounts, bank accounts, VAT rates — then map the
 * resulting codes into this instance's settings.
 *
 * WHY THIS EXISTS: the Xero Demo company resets roughly every 4 weeks and loses
 * every customisation, so without this the rig needs a long manual rebuild on a
 * recurring basis and drifts from stage in ways nobody notices until a test
 * asserts the wrong account.
 *
 * RUN IT LIKE THIS (from the e2e instance's workspace, as the `ims` user):
 *
 *   NODE_OPTIONS='--import tsx' node --env-file=.env scripts/provision-xero-demo.ts --dry-run
 *   NODE_OPTIONS='--import tsx' node --env-file=.env scripts/provision-xero-demo.ts
 *
 * The `--env-file` is not optional and `tsx script.ts` will NOT do: env must be
 * populated before this module's imports are evaluated, because they pull in the
 * db singleton, which reads DATABASE_URL at construction. Get it wrong and the
 * failure is the opaque `SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must
 * be a string`, not a missing-env message.
 *
 * IDEMPOTENT: every step reads Xero first and creates only what is missing, so it
 * is safe to re-run after each reset (and safe to re-run when nothing changed).
 *
 * THE ~4-WEEKLY RESET CYCLE. When the Demo company resets it is re-created with a
 * NEW tenantId, and every custom account, bank account, currency and tax rate is
 * gone. Recovery:
 *
 *   1. NODE_OPTIONS='--import tsx' node --env-file=.env \
 *        scripts/provision-xero-demo.ts --clear-tenant-pin
 *      The pin is ENFORCED on connect (selectXeroTenant() matches on tenantId),
 *      so a pin left over from the previous Demo makes the reconnect find no
 *      tenant. Clearing it first is not optional. This RELEASES the connection:
 *      it deletes the pin and stamps accounting_tokens.pinReleasedAt in one
 *      transaction, which is what tells IMS the pin's absence was deliberate.
 *      Deleting the settings row by hand does NOT do that and halts the sync
 *      (o3d-9tbz r6) — use this flag, or press Disconnect on /sync, which
 *      clears both halves and needs no script at all.
 *      RUN IT BEFORE THE PIN IS GONE. The release is recorded only when this is
 *      the statement that deletes the pin, and the receipt names the connection
 *      and the pin it released so it stops applying the moment either changes
 *      (o3d-9tbz r7). On an instance whose pin has already vanished it records
 *      nothing and does not lift the halt — that is Disconnect's job.
 *   2. A human re-consents at <public_app_url>/sync?connector=xero and picks
 *      "Demo Company (UK)". OAuth is interactive; it cannot be scripted.
 *   3. Re-run this script normally. It rebuilds the org and RE-PINS the new
 *      tenantId automatically — and re-pinning CONSUMES the release from step 1,
 *      both halves of it, in the same transaction (o3d-9tbz r9). A release is a
 *      receipt for having no pin; it must not outlive the pin coming back, or a
 *      later `DELETE FROM settings` reads as a deliberate release instead of
 *      halting the sync. Step 2 normally consumes it first; this is what makes
 *      the state impossible whichever of the two happens.
 *
 * ACCOUNT MAPPING ON RE-PIN. Re-pinning applies the same rule as an OAuth reconnect: a re-pin to a NEW organisation clears the
 * previous organisation's account codes, payment-account map, tax types and cached chart (and switches sync off); the SAME
 * organisation keeps them. A mapping with NO recorded owner makes the script refuse before writing the pin. After a Demo reset
 * that mapping is the old organisation's, so do NOT confirm its owner in the settings (that stamps stale values as owned): run
 * again with --clear-mapping, which clears it exactly as a known organisation change does, in the same transaction as the pin.
 * The pin transaction takes the same locks as the OAuth bind, so it is safe against a concurrent reconnect.
 *
 * SAFETY: refuses to run unless the connected tenant is literally
 * 'Demo Company (UK)', re-read live from GET /Organisation — a stale token row is
 * not enough. The tenant is resolved BY NAME, never by a stored id
 * (xero_expected_tenant_id was observed changing e7fb4378… -> 5c949ed5… within a
 * single day). The pin is still kept and refreshed: it is what stops this rig ever
 * connecting to a PRODUCTION Xero org, and it is only ever written after the live
 * name check passes. It also refuses to run against the stage database.
 *
 * TAX RATES ARE THE SUBTLE PART. The TAX001…TAXnnn values in
 * tax_rates.accounting_tax_type are ids Xero ASSIGNS to custom rates in creation
 * order. A reset wipes them; re-creating mints new ids, so any snapshot of the
 * id→rate mapping is worthless and, worse, silently points at the wrong VAT rate.
 * This script therefore creates each rate BY NAME, takes the TaxType Xero returns,
 * and writes that back to tax_rates.accounting_tax_type.
 */
import { Client } from 'pg'
import { readFileSync } from 'node:fs'
import { xeroGet, xeroPost, xeroPut } from '../lib/connectors/xero/api.ts'
import { syncChartOfAccounts } from '../lib/connectors/xero/accounts.ts'
import { xeroReportTaxType } from '../lib/connectors/xero/tax-rate-report-type.ts'
import { serializeXeroReleaseWitness } from '../lib/connectors/xero/tenant-guard.ts'
import { establishXeroPinRaw } from '../lib/connectors/xero/raw-pin-establishment.ts'
import { assertE2eDatabase } from '../e2e/full-chain/harness/db-guard.ts'
import { planMappedRateActivation } from '../e2e/full-chain/harness/mapped-tax-rates.ts'

const REQUIRED_TENANT = 'Demo Company (UK)'
const TEMPLATE_PATH = new URL('./xero-demo-template.json', import.meta.url).pathname
const DRY_RUN = process.argv.includes('--dry-run')
const CLEAR_TENANT_PIN = process.argv.includes('--clear-tenant-pin')
// Demo-reset recovery for a mapping with no recorded owner: clear it (same clear as a known organisation change) in the pin transaction.
const CLEAR_MAPPING = process.argv.includes('--clear-mapping')
// Remap-only: re-point tax_rates.accounting_tax_type at the ids the LIVE org
// actually uses, matching by name. Creates nothing, writes no settings, moves no
// tenant pin — so unlike a full provision it is safe against ANY instance that
// shares the Demo org, including stage (o3d-g4r).
const REMAP_ONLY = process.argv.includes('--remap-only')

type Template = {
  currencies: Array<{ code: string; name: string }>
  accounts: Array<{ code: string; name: string; type: string }>
  bankAccounts: Array<{ name: string; currencyCode: string }>
  taxRates: Array<{
    name: string
    reportingCategory: string | null
    usedFor: string | null
    rate: number
    components: Array<{ name: string; rate: number; isCompound: boolean }>
  }>
  settingAccountMap: Record<string, string>
}

type XeroAccount = { AccountID: string; Code?: string; Name: string; Type: string; Status: string }
type XeroTaxRate = { Name: string; TaxType: string; Status: string }
type XeroCurrency = { Code: string }

const created: string[] = []
const skipped: string[] = []

function log(msg: string) {
  console.log(`${DRY_RUN ? '[dry-run] ' : ''}${msg}`)
}

async function guardTenant(db: Client) {
  const url = process.env.DATABASE_URL ?? ''
  if (url.includes('onetwo3d_ims_dev') && !REMAP_ONLY) {
    throw new Error(
      'ABORT: DATABASE_URL points at the STAGE database (onetwo3d_ims_dev). A full provision ' +
        'creates accounts and rewrites settings — run it from the e2e instance only. ' +
        'If you meant to repair stale tax-type ids after a Demo reset, use --remap-only, ' +
        'which creates nothing and touches only tax_rates.accounting_tax_type.',
    )
  }

  const tok = await db.query<{ tenantName: string; tenantId: string }>(
    `select "tenantName", "tenantId" from accounting_tokens where connector = 'xero'`,
  )
  if (!tok.rows.length) throw new Error('ABORT: no Xero connection on this instance. Connect it first.')
  const { tenantName, tenantId } = tok.rows[0]
  if (tenantName !== REQUIRED_TENANT) {
    throw new Error(`ABORT: connected tenant is "${tenantName}", not "${REQUIRED_TENANT}". Refusing to provision.`)
  }

  // Confirm the token actually works AND that the live org agrees with the stored
  // name — a stale row must not be enough to unlock a write path.
  const org = await xeroGet<{ Organisations: Array<{ Name: string; BaseCurrency: string }> }>('Organisation')
  if (!org.ok || !org.data?.Organisations?.length) {
    throw new Error(`ABORT: could not read Organisation from Xero: ${org.error ?? 'unknown error'}`)
  }
  const live = org.data.Organisations[0]
  if (live.Name !== REQUIRED_TENANT) {
    throw new Error(`ABORT: live Xero org is "${live.Name}", not "${REQUIRED_TENANT}".`)
  }
  log(`tenant OK: ${live.Name} (${tenantId}), base currency ${live.BaseCurrency}`)

  // Re-pin from the LIVE connection every run. The Demo company resets ~4-weekly
  // and is re-created with a NEW tenantId, so a pin captured on a previous run goes
  // stale by design. That matters because the pin is ENFORCED on connect:
  // selectXeroTenant() (lib/connectors/xero/tenant-guard.ts) refuses a consent that
  // does not offer the pinned organisation, so a stale pin makes the next reconnect
  // fail — the safety feature locks you out of the very org it is protecting. The
  // callback now writes the pin and the token together in one transaction, so this
  // only ever re-asserts a value that already matches the stored token's tenantId; it
  // is kept because --clear-tenant-pin exists and a half-provisioned rig may have
  // neither. Re-pinning here keeps it correct without weakening it: we
  // only reach this line after asserting the LIVE org name is REQUIRED_TENANT, so
  // the pin can never be moved onto a production org.
  // Never move another instance's pin: --remap-only may target stage.
  //
  // AND RE-PINNING ENDS ANY OUTSTANDING RELEASE (o3d-9tbz r9). This used to be a bare INSERT of the
  // settings row, which is a different route to the pin from `bindXeroTenant` — and `bindXeroTenant`
  // was the only writer clearing the release receipt and its witness. So a completed provision left
  // this rig PINNED and still carrying a receipt for a pin that is no longer missing: invisible while
  // the pin is there, and one `DELETE FROM settings` from being read as a deliberate release, which is
  // the exemption r6/r7/r8 spent three rounds narrowing. The statements come from tenant-guard.ts so
  // that the pin write and the consumption cannot be separated by a writer that forgets one of them,
  // and they run in ONE transaction because a pin written without them is the state being removed.
  // The database enforces the same rule on every writer (migration 20260819210000); this is what makes
  // the script correct against an instance whose migrations predate it, and visible to whoever reads it.
  if (!DRY_RUN && !REMAP_ONLY) {
    await db.query('begin')
    try {
      // The pin statements AND the organisation-change rule for the account mapping (a re-pin to a NEW tenant clears
      // the previous organisation's codes; a mapping with no recorded owner refuses), shared with the OAuth bind.
      const outcome = await establishXeroPinRaw(db, tenantId, { clearOwnerlessMapping: CLEAR_MAPPING })
      log(`account mapping: ${outcome.decision}`)
      await db.query('commit')
    } catch (e) {
      await db.query('rollback')
      throw e
    }
    log(`tenant pin refreshed -> ${tenantId} (any outstanding pin release is consumed with it)`)
  }

  return live.BaseCurrency
}

/**
 * Re-point this instance's tax_rates.accounting_tax_type at the ids the LIVE org
 * uses, matching on NAME. Creates nothing.
 *
 * Needed because Xero mints TAX001..TAXnnn for custom rates in CREATION ORDER: a
 * ~4-weekly Demo reset destroys them, and re-creating them in a different order
 * leaves stored ids resolving to a VALID BUT WRONG rate — i.e. invoices post with
 * the wrong VAT, silently (o3d-g4r: 30/35 of stage's mappings were wrong).
 */
async function remapOnly(db: Client) {
  const live = await xeroGet<{ TaxRates: Array<{ Name: string; TaxType: string; Status: string }> }>('TaxRates')
  if (!live.ok) throw new Error(`Could not read TaxRates: ${live.error}`)
  const byName = new Map(
    (live.data?.TaxRates ?? []).filter((r) => r.Status === 'ACTIVE').map((r) => [r.Name, r.TaxType]),
  )

  // "active" is NOT the right test for "needs a Xero mapping" (o3d-6ec).
  //
  // A storefront mapping can point at an INACTIVE rate, and resolveWcTaxRateById
  // (field-mapping.ts:315) returns whatever the mapping names WITHOUT filtering on active —
  // so that rate is used to tax real orders. Scoping the remap to active rates therefore
  // left every such rate with a null accounting_tax_type, and the invoice posts to Xero with
  // no TaxType at all. Both instances map WC rate 112 to "UK Standard Rate (20%)", which is
  // inactive: on the e2e rig that left 33 of 65 WC mappings resolving to no Xero type.
  //
  // A rate needs a mapping if it is active OR if a storefront mapping points at it.
  const rows = (await db.query<{ name: string; accounting_tax_type: string | null }>(
    `select name, accounting_tax_type from tax_rates
      where active
         or id in (select "taxRateId" from shopping_tax_rate_mappings)
      order by name`,
  )).rows

  // Only CUSTOM ids rot. Xero mints TAX001..TAXnnn per-org in creation order, so a
  // reset invalidates them. Its BUILT-IN types (OUTPUT2, RRINPUT, ZERORATEDOUTPUT,
  // EXEMPTOUTPUT, NONE…) are stable across orgs and resets, so a mapping onto one is
  // correct and must be left alone — matching those by NAME would drag them onto a
  // same-named CUSTOM rate this template creates (e.g. IMS "UK VAT" is deliberately
  // mapped to the built-in OUTPUT2, whose Xero name is "20% (VAT on Income)"), which
  // would silently change posting behaviour rather than repair it.
  // Three cases, and conflating them is a real bug: an UNSET mapping needs one
  // (a freshly copied rate has none), a TAX0nn may have rotted, and a built-in is
  // already right.
  const isCustomId = (t: string | null) => !!t && /^TAX\d+$/.test(t)
  const isUnset = (t: string | null) => !t || t.trim() === ''

  let fixed = 0, already = 0, unmatched = 0, builtin = 0
  for (const r of rows) {
    if (!isUnset(r.accounting_tax_type) && !isCustomId(r.accounting_tax_type)) {
      builtin++
      continue
    }
    const liveType = byName.get(r.name)
    if (!liveType) {
      unmatched++
      console.warn(`  ! "${r.name}" has no ACTIVE rate of that name in Xero — left as ${r.accounting_tax_type ?? '(unset)'}`)
      continue
    }
    if (liveType === r.accounting_tax_type) { already++; continue }
    log(`  ${r.name}: ${r.accounting_tax_type ?? '(unset)'} -> ${liveType}`)
    if (!DRY_RUN) {
      await db.query(
        `update tax_rates set accounting_tax_type = $1, "updatedAt" = now() where name = $2 and replaced_by_id is null`,
        [liveType, r.name],
      )
    }
    fixed++
  }
  console.log(`\n--- remap summary ---`)
  console.log(`  corrected          : ${fixed}`)
  console.log(`  already correct    : ${already}`)
  console.log(`  built-in, untouched: ${builtin}  (stable across resets — not remapped by design)`)
  console.log(`  unmatched          : ${unmatched}${unmatched ? '  <-- these cannot post until the rate exists in Xero' : ''}`)
  if (DRY_RUN) console.log('\nDRY RUN — nothing was written.')
}

/**
 * RELEASE the tenant pin so a human can re-consent after a Demo reset.
 *
 * Needed because the pin is enforced on connect against a tenantId that no longer
 * exists; without clearing it the reconnect finds no tenant and is refused.
 *
 * TWO STATEMENTS, ONE TRANSACTION (o3d-9tbz r6). Deleting the pin on its own is
 * indistinguishable from the pin having been LOST — a settings table restored from a
 * different backup than accounting_tokens, or a hand-run delete — and IMS now halts
 * the sync in that state rather than treating an absent pin as permission. What makes
 * this release legitimate is the receipt it leaves on the token row: `pinReleasedAt`
 * is stamped in the same transaction that removes the pin, so the two either both
 * happen or neither does, and a crash between them cannot leave the rig halted with
 * nothing to explain it. The receipt is cleared by the next connect, which writes a
 * pin again — the exemption lasts exactly as long as the state it describes.
 *
 * THE RECEIPT NAMES WHAT IT RELEASED (o3d-9tbz r7), and it is stamped ONLY when this
 * statement is the thing that removes the pin. Two changes, both closing the same
 * shape of hole — a receipt that outlives its state:
 *
 *   - It records the connection generation the token row carried and the tenant id the
 *     DELETED pin named, so IMS can check the receipt still describes the row it is on.
 *     A token row restored from a dump taken while a release was outstanding lands on a
 *     different connection and is refused as a stale release instead of being believed.
 *   - No pin deleted, no receipt. Running this flag against an instance whose pin is
 *     ALREADY gone used to stamp a release for a pin it had not removed, which turned a
 *     halted (tamper-evident) rig into an exempt one — i.e. the very bypass r6 closed,
 *     reachable by running the documented recovery. It now reports that there was
 *     nothing to release and changes nothing.
 *
 * A re-run is idempotent for the same reason: the second run finds no pin, so it stamps
 * nothing and leaves the outstanding release exactly where it was.
 *
 * ON A SPLIT BINDING it deliberately does NOT unlock the sync. If the pin named one
 * organisation and the token another, the receipt records the pin's organisation, which
 * does not match the token's — so IMS keeps refusing. Deleting one half of a
 * contradiction does not resolve it, and the remedy for that state is Disconnect.
 *
 * AND THE RELEASE IS WITNESSED IN BOTH TABLES (o3d-9tbz r8). Everything r7 checks the
 * receipt against — the connection generation, the token's own tenant — is a column on
 * the SAME ROW as the receipt, so an accounting_tokens row restored from a dump taken
 * while a release was outstanding arrives carrying its own corroboration and passes.
 * The receipt cannot be the only witness to itself, so this transaction writes a third
 * statement: the `xero_pin_release_witness` settings row, naming the same connection and
 * the same released pin. It stays with the INSTANCE — a copied token row cannot bring it
 * — and IMS honours a release only when both halves describe the same one. It is deleted
 * by the connect that writes a pin again, and by Disconnect.
 *
 * Three statements, still one transaction, still all-or-nothing: a crash cannot leave a
 * receipt with no witness (a halt nobody caused) or a witness with no receipt (a
 * half-record waiting for a token row to corroborate).
 */
async function clearTenantPin(db: Client) {
  await db.query('begin')
  let cleared: string | null = null
  let stampedRows: Array<{ tenantId: string; pinReleasedTenantId: string | null; pinReleasedGeneration: string | null }> = []
  try {
    const before = await db.query<{ value: string }>(
      `delete from settings where key = 'xero_expected_tenant_id' returning value`,
    )
    cleared = before.rows.length ? before.rows[0].value : null
    if (cleared !== null) {
      // The receipt describes THIS release: when, on which connection, and for which pin. The
      // generation is copied from the row's own column inside the same statement, so it cannot be a
      // value read a moment ago and gone stale; the tenant id is the pin that was actually deleted,
      // taken from the DELETE's own RETURNING rather than from anything this script assumes.
      const stamped = await db.query<{ tenantId: string; pinReleasedTenantId: string | null; pinReleasedGeneration: string | null }>(
        `update accounting_tokens
            set "pinReleasedAt" = now(),
                "pinReleasedGeneration" = "connectionGeneration",
                "pinReleasedTenantId" = $1,
                "updatedAt" = now()
          where connector = 'xero'
          returning "tenantId", "pinReleasedTenantId", "pinReleasedGeneration"`,
        [cleared],
      )
      stampedRows = stamped.rows
      // The half that stays behind. Built from what the UPDATE actually wrote rather than from
      // anything this script assumed, and serialised by the same function the guard parses with, so
      // the two cannot drift into disagreeing about the format. No token row means no receipt to
      // witness — and nothing halted, because the halt is a question about a token row.
      for (const row of stamped.rows) {
        await db.query(
          `insert into settings (key, value, "updatedAt") values ('xero_pin_release_witness', $1, now())
             on conflict (key) do update set value = excluded.value, "updatedAt" = now()`,
          [serializeXeroReleaseWitness({ generation: row.pinReleasedGeneration, tenantId: cleared })],
        )
      }
    }
    await db.query('commit')
  } catch (e) {
    await db.query('rollback')
    throw e
  }

  console.log(
    cleared === null
      ? 'tenant pin already absent — nothing to clear, and NO release was recorded. A release is only\n' +
        'meaningful when this is the statement that removes the pin; stamping one for a pin that was\n' +
        'already gone would turn a halted instance into an exempt one. If the sync is halted, the\n' +
        'remedy is Disconnect on /sync, which clears both halves together.'
      : `cleared stale tenant pin (was ${cleared}).`,
  )
  const split = stampedRows.filter((row) => row.tenantId !== row.pinReleasedTenantId)
  console.log(
    stampedRows.length > 0
      ? 'recorded the release in BOTH halves — on the Xero token row (accounting_tokens.pinReleasedAt,\n' +
        'and the connection and pin it released) and beside the deleted pin (settings\n' +
        'xero_pin_release_witness) — so IMS treats the missing pin as deliberate instead of halting the\n' +
        'sync. A token row copied elsewhere does not carry the second half, and is not exempt there.'
      : cleared === null
        ? 'nothing was released.'
        : 'no Xero token row to record the release on — there is no connection, so nothing was halted.',
  )
  for (const row of split) {
    console.warn(
      `  ! the pin released (${row.pinReleasedTenantId}) named a DIFFERENT organisation from the stored\n` +
        `    token (${row.tenantId}). This instance's binding was already split, and releasing one half\n` +
        '    does not resolve it: IMS will keep refusing until you press Disconnect on /sync, which\n' +
        '    clears the token and the pin together.',
    )
  }
  console.log(
    '\nNext: reconnect at <public_app_url>/sync?connector=xero, choose "Demo Company (UK)",\n' +
      'then re-run this script WITHOUT --clear-tenant-pin to rebuild the org and re-pin.',
  )
}

async function ensureCurrencies(t: Template, baseCurrency: string) {
  const res = await xeroGet<{ Currencies: XeroCurrency[] }>('Currencies')
  if (!res.ok) throw new Error(`Could not read Currencies: ${res.error}`)
  const have = new Set((res.data?.Currencies ?? []).map((c) => c.Code))

  for (const c of t.currencies) {
    if (have.has(c.code)) { skipped.push(`currency ${c.code}`); continue }
    if (c.code === baseCurrency) { skipped.push(`currency ${c.code} (base)`); continue }
    log(`creating currency ${c.code} (${c.name})`)
    if (DRY_RUN) { created.push(`currency ${c.code}`); continue }
    // Currencies is GET/PUT only — POST 404s (not 405, which is why that failure
    // reads as "Unknown error" rather than method-not-allowed). The body is a bare
    // object: wrapping it as {Currencies:[...]} parses but yields
    // "A validation exception occurred: A currency code must be provided."
    const r = await xeroPut('Currencies', { Code: c.code })
    if (!r.ok) throw new Error(`Failed to create currency ${c.code}: ${r.error}`)
    created.push(`currency ${c.code}`)
  }
}

async function ensureAccounts(t: Template) {
  const res = await xeroGet<{ Accounts: XeroAccount[] }>('Accounts')
  if (!res.ok) throw new Error(`Could not read Accounts: ${res.error}`)
  const live = res.data?.Accounts ?? []

  for (const a of t.accounts) {
    const existing = live.find((x) => x.Code === a.code)
    if (existing) {
      if (existing.Name !== a.name) {
        // Don't rename: a code the template wants but pointing at something else is
        // a real conflict the operator must see, not something to silently coerce.
        console.warn(
          `WARNING: account ${a.code} exists as "${existing.Name}" but the template expects ` +
            `"${a.name}". Leaving it alone — reconcile this by hand.`,
        )
      }
      skipped.push(`account ${a.code}`)
      continue
    }
    log(`creating account ${a.code} ${a.name} (${a.type})`)
    if (DRY_RUN) { created.push(`account ${a.code}`); continue }
    // PUT is Xero's create verb for Accounts (POST is update).
    const r = await xeroPut('Accounts', { Code: a.code, Name: a.name, Type: a.type })
    if (!r.ok) throw new Error(`Failed to create account ${a.code}: ${r.error}`)
    created.push(`account ${a.code}`)
  }
}

async function ensureBankAccounts(t: Template) {
  const res = await xeroGet<{ Accounts: XeroAccount[] }>('Accounts?where=Type%3D%3D%22BANK%22')
  if (!res.ok) throw new Error(`Could not read bank Accounts: ${res.error}`)
  const live = res.data?.Accounts ?? []

  for (const b of t.bankAccounts) {
    if (live.some((x) => x.Name === b.name)) { skipped.push(`bank ${b.name}`); continue }
    log(`creating bank account ${b.name} [${b.currencyCode}]`)
    if (DRY_RUN) { created.push(`bank ${b.name}`); continue }
    // Bank accounts carry no Code in this org (they are matched by name), and Xero
    // requires a BankAccountNumber — derive a stable, obviously-synthetic one.
    const r = await xeroPut('Accounts', {
      Name: b.name,
      Type: 'BANK',
      BankAccountNumber: `E2E${b.name.replace(/[^A-Za-z0-9]/g, '').toUpperCase()}`.slice(0, 30),
      CurrencyCode: b.currencyCode,
    })
    if (!r.ok) throw new Error(`Failed to create bank account ${b.name}: ${r.error}`)
    created.push(`bank ${b.name}`)
  }
}

/**
 * Create each rate by name and record the TaxType Xero returns.
 * Returns name -> TaxType for every template rate (existing or created).
 */
async function ensureTaxRates(t: Template): Promise<Map<string, string>> {
  const res = await xeroGet<{ TaxRates: XeroTaxRate[] }>('TaxRates')
  if (!res.ok) throw new Error(`Could not read TaxRates: ${res.error}`)
  const live = res.data?.TaxRates ?? []
  const resolved = new Map<string, string>()

  for (const r of t.taxRates) {
    const existing = live.find((x) => x.Name === r.name && x.Status === 'ACTIVE')
    if (existing) {
      resolved.set(r.name, existing.TaxType)
      skipped.push(`taxrate ${r.name}`)
      continue
    }
    log(`creating tax rate ${r.name} (${r.components.map((c) => `${c.rate * 100}%`).join('+')}) -> ${xeroReportTaxType({ reportingCategory: r.reportingCategory, usedFor: r.usedFor, name: r.name, rate: r.rate })}`)
    // Count before the dry-run bail: a dry run that under-reports what it would
    // create is worse than none — the first version said "created: 15" for a run
    // that would in fact have created 50.
    created.push(`taxrate ${r.name}`)
    if (DRY_RUN) continue
    // Xero REQUIRES ReportTaxType on a custom rate ("The report tax type is
    // required"). Derive it with the app's own operator-confirmed, unit-tested
    // mapper rather than inventing a VAT-return box here — it encodes real
    // decisions (EU/VOEC distance sales -> MOSSSALES, reverse charge wins, Xero
    // rejects NONE and rejects EXEMPT with a non-zero component).
    const reportTaxType = xeroReportTaxType({
      reportingCategory: r.reportingCategory,
      usedFor: r.usedFor,
      name: r.name,
      rate: r.rate,
    })
    const payload = {
      TaxRates: [
        {
          Name: r.name,
          ReportTaxType: reportTaxType,
          TaxComponents: r.components.map((c) => ({
            Name: c.name,
            Rate: Math.round(c.rate * 100 * 10000) / 10000,
            IsCompound: c.isCompound || undefined,
          })),
          Status: 'ACTIVE',
        },
      ],
    }
    const post = await xeroPost<{ TaxRates: Array<{ TaxType: string; Name: string }> }>('TaxRates', payload)
    if (!post.ok || !post.data?.TaxRates?.length) {
      throw new Error(`Failed to create tax rate ${r.name}: ${post.error}`)
    }
    resolved.set(r.name, post.data.TaxRates[0].TaxType)
  }
  return resolved
}

/** Point tax_rates.accounting_tax_type at the ids Xero actually assigned. */
async function remapTaxTypes(db: Client, resolved: Map<string, string>) {
  let changed = 0
  for (const [name, taxType] of resolved) {
    const r = await db.query(
      `update tax_rates set accounting_tax_type = $1, "updatedAt" = now()
        where name = $2 and replaced_by_id is null and coalesce(accounting_tax_type,'') <> $1`,
      [taxType, name],
    )
    if (r.rowCount) { changed += r.rowCount; log(`remapped tax rate "${name}" -> ${taxType}`) }
  }
  log(`tax type remap: ${changed} row(s) updated`)
}

/**
 * Switch ON every IMS tax rate a WooCommerce tax rate is mapped to, when it carries a tax type the
 * live org reports ACTIVE. An inactive mapped rate makes the importer hold the sales invoice of any
 * order that moved money under it (wc_invoice_tax_does_not_reconcile); the product guard stays as it
 * is and the rig is what gets fixed. Runs only against the e2e database (exact-name guard) - never
 * stage, never production - and only after remapTaxTypes, so the types are current.
 */
async function activateMappedTaxRates(db: Client) {
  assertE2eDatabase('activateMappedTaxRates') // belt and braces: guardTenant already checked before any write
  const live = await xeroGet<{ TaxRates: XeroTaxRate[] }>('TaxRates')
  if (!live.ok) throw new Error(`Could not read TaxRates: ${live.error}`)
  const liveTypes = new Set((live.data?.TaxRates ?? []).filter((r) => r.Status === 'ACTIVE').map((r) => r.TaxType))
  const rows = (await db.query<{ id: string; name: string; active: boolean; accounting_tax_type: string | null; replaced_by_id: string | null }>(
    `select id, name, active, accounting_tax_type, replaced_by_id from tax_rates
      where not active
        and id in (select "taxRateId" from shopping_tax_rate_mappings)
      order by name`,
  )).rows.map((r) => ({ id: r.id, name: r.name, active: r.active, accountingTaxType: r.accounting_tax_type, replacedById: r.replaced_by_id }))
  const plan = planMappedRateActivation(rows, liveTypes)
  for (const b of plan.blocked) console.warn(`  ! mapped tax rate "${b.rate.name}" stays INACTIVE: ${b.reason}`)
  for (const r of plan.activate) {
    log(`${DRY_RUN ? 'would activate' : 'activating'} mapped tax rate "${r.name}" (${r.accountingTaxType})`)
    if (!DRY_RUN) await db.query(`update tax_rates set active = true, "updatedAt" = now() where id = $1 and replaced_by_id is null`, [r.id])
  }
  log(`mapped tax rates: ${plan.activate.length} activated, ${plan.blocked.length} blocked`)
}

async function applySettings(db: Client, t: Template) {
  for (const [key, value] of Object.entries(t.settingAccountMap)) {
    if (DRY_RUN) { log(`would set ${key}=${value}`); continue }
    await db.query(
      `insert into settings (key, value, "updatedAt") values ($1, $2, now())
         on conflict (key) do update set value = excluded.value, "updatedAt" = now()`,
      [key, value],
    )
    log(`set ${key}=${value}`)
  }
}

async function main() {
  const t: Template = JSON.parse(readFileSync(TEMPLATE_PATH, 'utf8'))
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  try {
    if (CLEAR_TENANT_PIN) {
      await clearTenantPin(db)
      return
    }
    // A full provision writes to Xero and the database: refuse any database but the e2e one BEFORE the first write.
    if (!REMAP_ONLY) assertE2eDatabase('provision-xero-demo (full provision)')
    const baseCurrency = await guardTenant(db)
    if (REMAP_ONLY) {
      await remapOnly(db)
      return
    }
    await ensureCurrencies(t, baseCurrency)
    await ensureAccounts(t)
    await ensureBankAccounts(t)
    // Populate the LOCAL chart-of-accounts cache (accounting_accounts) from Xero, after the accounts and
    // bank accounts exist so the cache captures them. The payment processor resolves a bankAccountId
    // against this table and the Pay Bill UI lists bank accounts from it (listStoredBankAccounts); an
    // unpopulated cache makes INVOICE_PAYMENT/BILL_PAYMENT fail "Bank account not found in synced Xero
    // chart of accounts". The Demo resets ~4-weekly, so this must run every provision, not once. (o3d-lgo.12)
    if (DRY_RUN) {
      log('DRY RUN — would sync the Xero chart of accounts into the local accounting_accounts cache')
    } else {
      const chart = await syncChartOfAccounts()
      log(`synced ${chart.synced} account(s) into the local chart-of-accounts cache${chart.errors.length ? ` (${chart.errors.length} error(s))` : ''}`)
    }
    const resolved = await ensureTaxRates(t)
    if (!DRY_RUN) await remapTaxTypes(db, resolved)
    await activateMappedTaxRates(db) // reports only under --dry-run
    await applySettings(db, t)

    console.log(`\n--- summary ---`)
    console.log(`created: ${created.length}`)
    for (const c of created) console.log(`  + ${c}`)
    console.log(`already present: ${skipped.length}`)
    if (DRY_RUN) console.log(`\nDRY RUN — nothing was written.`)
  } finally {
    await db.end()
  }
}

main().catch((e) => {
  console.error(`\n${e instanceof Error ? e.message : e}`)
  process.exit(1)
})
