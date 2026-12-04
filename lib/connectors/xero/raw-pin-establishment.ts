/**
 * Establishing a Xero pin from a RAW-SQL writer (the demo provisioner) applies the SAME account-mapping rule as the OAuth bind.
 *
 * `bindXeroTenant` resets the organisation-keyed account mapping when the organisation changes. A raw-SQL writer that only ran
 * `xeroPinEstablishmentStatements` pinned the new tenant and left the previous organisation's account codes, payment-account
 * map and tax types active, stamped as nothing. This is the one entry point such a writer must use instead.
 *
 * THE RULE IS NOT COPIED. The verdict is `mappingResetDecision`, the same function `resetAccountMappingForOrganisationChange`
 * asks, and the key lists are the shared `XERO_ACCOUNT_MAPPING_KEYS` / `DERIVED_ORG_KEYED_KEYS`. Only the I/O is spelled in SQL.
 *
 * EVIDENCE OF THE PREVIOUS ORGANISATION is the stamp (`xero_account_mapping_tenant_id`) alone. The token row is NOT used: a raw
 * writer runs after the connection was bound, so the token already names the NEW organisation and would read every re-pin as
 * "same". With no stamp and a mapping present the verdict is `hold`; the OAuth bind answers that by keeping the mapping and
 * switching sync off, and a raw writer has no operator to confirm, so it REFUSES (throws, before writing the pin) instead.
 *
 * LOCK ORDER. `bindXeroTenant` takes the accounting selection advisory lock and `FOR UPDATE` on the account-mapping rows BEFORE it
 * writes the pin (auth.ts states it as an invariant). This writer takes the SAME lock set, through the SAME helper, as its first
 * statements and before every read, so a concurrent OAuth reconnect cannot deadlock with it and the decision reads cannot act on
 * a mapping that changed underneath them.
 *
 * Call it inside ONE transaction on the caller's client: refusal and clearing both depend on rolling back with the pin, and the
 * locks are transaction-scoped. It checks that it is in one and throws otherwise.
 */
import { lockAccountingMappingSelection, type PluginSelectionLockTx } from '../../integration-plugin-selection-lock'
import { xeroPinEstablishmentStatements } from './tenant-guard'
import {
  DERIVED_ORG_KEYED_KEYS,
  SYNC_ENABLED_KEY,
  XERO_ACCOUNT_MAPPING_KEYS,
  XERO_ACCOUNT_MAPPING_TENANT_KEY,
  XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY,
  holdsMapping,
  mappingResetDecision,
  type MappingResetDecision,
} from './account-mapping-rebind'

/** The part of a `pg` client this uses; a test double or a transaction client fits. */
export type RawSqlClient = { query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> }

export type RawPinOptions = {
  /** An ownerless mapping (verdict `hold`) is cleared, exactly as the `clear` verdict clears it, instead of refusing. */
  clearOwnerlessMapping?: boolean
}

export type RawPinOutcome = { decision: MappingResetDecision; previousTenantId: string | null }

const CONNECTOR = 'xero'

/** Adapt a raw client to the tagged-template shape the shared lock helper takes, so its SQL is reused, not copied. */
function asLockTx(db: RawSqlClient): PluginSelectionLockTx {
  const run = async (strings: TemplateStringsArray, values: unknown[]) => {
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''), '')
    return db.query(text, values)
  }
  return {
    $executeRaw: async (strings, ...values) => (await run(strings, values)).rows.length,
    $queryRaw: (async (strings: TemplateStringsArray, ...values: unknown[]) => (await run(strings, values)).rows) as PluginSelectionLockTx['$queryRaw'],
  }
}

export async function establishXeroPinRaw(db: RawSqlClient, tenantId: string, options: RawPinOptions = {}): Promise<RawPinOutcome> {
  // LOCKS FIRST, before any read (see the header).
  await lockAccountingMappingSelection(asLockTx(db), 'xero')
  // The lock rows were materialised and row-locked, which assigns a transaction id. Outside a transaction (autocommit) that
  // id is already gone, so an unassigned one here means the locks were released the moment they were taken.
  const inTx = await db.query(`select pg_current_xact_id_if_assigned() is not null as in_tx`)
  if (inTx.rows[0]?.in_tx !== true) {
    throw new Error('establishXeroPinRaw must run inside one transaction (begin ... commit) on the client it is given; the account-mapping locks would not be held otherwise.')
  }

  const owned = await db.query(`select key, value from settings where key = any($1)`, [[XERO_ACCOUNT_MAPPING_TENANT_KEY, XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY]])
  const byKey = new Map<string, string>(owned.rows.map((row) => [String(row.key), String(row.value)]))
  const held = byKey.get(XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY)?.trim() === 'true'
  const previousTenantId = held ? null : (byKey.get(XERO_ACCOUNT_MAPPING_TENANT_KEY)?.trim() || null)

  const mapped = await db.query(`select key, value from settings where key = any($1)`, [[...XERO_ACCOUNT_MAPPING_KEYS]])
  const taxRates = await db.query(`select count(*)::int as n from tax_rates where accounting_tax_type is not null or scheme_posting_tax_type is not null`)
  const components = await db.query(`select count(*)::int as n from tax_rate_components where accounting_tax_type is not null`)
  const mappingPresent = mapped.rows.some((row) => holdsMapping(String(row.key), String(row.value)))
    || Number(taxRates.rows[0]?.n ?? 0) > 0 || Number(components.rows[0]?.n ?? 0) > 0

  const verdict = mappingResetDecision({ previousTenantId, newTenantId: tenantId, mappingPresent })
  const decision: MappingResetDecision = verdict === 'hold' && options.clearOwnerlessMapping ? 'clear' : verdict
  if (decision === 'hold') {
    throw new Error(
      'ABORT: the Xero account mapping has no recorded owner (no xero_account_mapping_tenant_id, or it is held for confirmation), '
      + `so re-pinning to ${tenantId} could leave another organisation's account codes active. Nothing was written. `
      + 'If this is a Demo reset and the mapping is the previous organisation\'s, run again with --clear-mapping, which clears it exactly as a known organisation change does. Do not confirm the owner: that would stamp the old organisation\'s values as owned.',
    )
  }

  for (const statement of xeroPinEstablishmentStatements(tenantId)) await db.query(statement.text, statement.values)
  if (decision === 'same') {
    await stamp(db, tenantId)
    return { decision, previousTenantId }
  }

  // Caches go on every path other than known-same; mappings only on a KNOWN change (the rebind rule).
  await db.query(`delete from settings where key = any($1)`, [[...DERIVED_ORG_KEYED_KEYS]])
  await db.query(`delete from accounting_accounts where connector = $1`, [CONNECTOR])
  if (decision === 'clear') {
    await db.query(`delete from settings where key = any($1)`, [[...XERO_ACCOUNT_MAPPING_KEYS, SYNC_ENABLED_KEY]])
    await db.query(`update tax_rates set accounting_tax_type = null, scheme_posting_tax_type = null, "updatedAt" = now() where accounting_tax_type is not null or scheme_posting_tax_type is not null`)
    await db.query(`update tax_rate_components set accounting_tax_type = null, updated_at = now() where accounting_tax_type is not null`)
  }
  await stamp(db, tenantId)
  return { decision, previousTenantId }
}

async function stamp(db: RawSqlClient, tenantId: string): Promise<void> {
  await db.query(
    `insert into settings (key, value, "updatedAt") values ($1, $2, now())\n   on conflict (key) do update set value = excluded.value, "updatedAt" = now()`,
    [XERO_ACCOUNT_MAPPING_TENANT_KEY, tenantId],
  )
  await db.query(`delete from settings where key = $1`, [XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY])
}

