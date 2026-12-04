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
 * Call it inside ONE transaction on the caller's client: refusal and clearing both depend on rolling back with the pin.
 */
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

export type RawPinOutcome = { decision: MappingResetDecision; previousTenantId: string | null }

const CONNECTOR = 'xero'

export async function establishXeroPinRaw(db: RawSqlClient, tenantId: string): Promise<RawPinOutcome> {
  const owned = await db.query(`select key, value from settings where key = any($1)`, [[XERO_ACCOUNT_MAPPING_TENANT_KEY, XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY]])
  const byKey = new Map<string, string>(owned.rows.map((row) => [String(row.key), String(row.value)]))
  const held = byKey.get(XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY)?.trim() === 'true'
  const previousTenantId = held ? null : (byKey.get(XERO_ACCOUNT_MAPPING_TENANT_KEY)?.trim() || null)

  const mapped = await db.query(`select key, value from settings where key = any($1)`, [[...XERO_ACCOUNT_MAPPING_KEYS]])
  const taxRates = await db.query(`select count(*)::int as n from tax_rates where accounting_tax_type is not null or scheme_posting_tax_type is not null`)
  const components = await db.query(`select count(*)::int as n from tax_rate_components where accounting_tax_type is not null`)
  const mappingPresent = mapped.rows.some((row) => holdsMapping(String(row.key), String(row.value)))
    || Number(taxRates.rows[0]?.n ?? 0) > 0 || Number(components.rows[0]?.n ?? 0) > 0

  const decision = mappingResetDecision({ previousTenantId, newTenantId: tenantId, mappingPresent })
  if (decision === 'hold') {
    throw new Error(
      'ABORT: the Xero account mapping has no recorded owner (no xero_account_mapping_tenant_id, or it is held for confirmation), '
      + `so re-pinning to ${tenantId} could leave another organisation's account codes active. Nothing was written. `
      + 'Confirm the mapping owner in the IMS Xero settings (or clear the mapping), then run again.',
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
    await db.query(`update tax_rate_components set accounting_tax_type = null where accounting_tax_type is not null`)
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

