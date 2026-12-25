import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'
import pg from 'pg'

/**
 * The raw-SQL Xero pin writer applies the account-mapping rebind rule (DB tier). Everything runs in a transaction that is rolled back,
 * so no shared row survives. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/xero-raw-pin-mapping-reset.test.ts would have been skipped')
}

const OLD_ORG = 'aaaaaaaa-0000-0000-0000-00000000000a'
const NEW_ORG = 'bbbbbbbb-0000-0000-0000-00000000000b'

async function inRolledBackTransaction(body: (db: pg.Client) => Promise<void>) {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  try {
    await db.query('begin')
    // A known-empty slate inside the transaction.
    await db.query(`delete from settings where key like 'xero\\_%' or key like 'accounting\\_%'`)
    await db.query(`update tax_rates set accounting_tax_type = null, scheme_posting_tax_type = null`)
    await db.query(`update tax_rate_components set accounting_tax_type = null`)
    await db.query(`delete from accounting_accounts`)
    await body(db)
  } finally {
    await db.query('rollback').catch(() => undefined)
    await db.end()
  }
}

async function setting(db: pg.Client, key: string): Promise<string | null> {
  const r = await db.query(`select value from settings where key = $1`, [key])
  return r.rows.length ? r.rows[0].value : null
}

async function seedMapping(db: pg.Client, stampedTo: string | null) {
  await db.query(`insert into settings (key, value, "updatedAt") values ('xero_sales_account', '200', now()), ('xero_sync_enabled', 'true', now())`)
  if (stampedTo) await db.query(`insert into settings (key, value, "updatedAt") values ('xero_account_mapping_tenant_id', $1, now())`, [stampedTo])
  await db.query(`insert into tax_rates (id, name, rate, accounting_tax_type, "updatedAt") values ('rawpin-rate', 'Raw pin rate', 0.2, 'TAX001', now())`)
  await db.query(`insert into accounting_accounts (id, connector, "externalAccountId", name, type, "syncedAt") values ('rawpin-acct', 'xero', 'ext-1', 'Old chart', 'REVENUE', now())`)
}

test('a re-pin to a NEW tenant clears the previous organisation mapping and stamps the new one', { skip }, async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  await inRolledBackTransaction(async (db) => {
    await seedMapping(db, OLD_ORG)
    const outcome = await establishXeroPinRaw(db, NEW_ORG)
    assert.equal(outcome.decision, 'clear')
    assert.equal(await setting(db, 'xero_expected_tenant_id'), NEW_ORG)
    assert.equal(await setting(db, 'xero_sales_account'), null)
    assert.equal(await setting(db, 'xero_sync_enabled'), null)
    assert.equal(await setting(db, 'xero_account_mapping_tenant_id'), NEW_ORG)
    assert.equal((await db.query(`select 1 from tax_rates where id = 'rawpin-rate' and accounting_tax_type is null`)).rowCount, 1)
    assert.equal((await db.query(`select 1 from accounting_accounts where id = 'rawpin-acct'`)).rowCount, 0)
  })
})

test('a re-pin to the SAME tenant keeps the mapping and the cached chart', { skip }, async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  await inRolledBackTransaction(async (db) => {
    await seedMapping(db, NEW_ORG)
    const outcome = await establishXeroPinRaw(db, NEW_ORG)
    assert.equal(outcome.decision, 'same')
    assert.equal(await setting(db, 'xero_expected_tenant_id'), NEW_ORG)
    assert.equal(await setting(db, 'xero_sales_account'), '200')
    assert.equal(await setting(db, 'xero_sync_enabled'), 'true')
    assert.equal((await db.query(`select 1 from tax_rates where id = 'rawpin-rate' and accounting_tax_type = 'TAX001'`)).rowCount, 1)
    assert.equal((await db.query(`select 1 from accounting_accounts where id = 'rawpin-acct'`)).rowCount, 1)
  })
})

test('a mapping with NO recorded owner refuses before writing the pin', { skip }, async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  await inRolledBackTransaction(async (db) => {
    await seedMapping(db, null)
    await assert.rejects(() => establishXeroPinRaw(db, NEW_ORG), /no recorded owner/)
    assert.equal(await setting(db, 'xero_expected_tenant_id'), null, 'no pin written')
    assert.equal(await setting(db, 'xero_sales_account'), '200', 'mapping untouched')
  })
})

test('an empty slate is simply stamped', { skip }, async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  await inRolledBackTransaction(async (db) => {
    const outcome = await establishXeroPinRaw(db, NEW_ORG)
    assert.equal(outcome.decision, 'stamp-only')
    assert.equal(await setting(db, 'xero_account_mapping_tenant_id'), NEW_ORG)
    assert.equal(await setting(db, 'xero_expected_tenant_id'), NEW_ORG)
  })
})

test('--clear-mapping: an ownerless mapping is cleared like a known change, in the same transaction', { skip }, async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  await inRolledBackTransaction(async (db) => {
    await seedMapping(db, null)
    await db.query(`insert into tax_rate_components (id, tax_rate_id, name, rate, accounting_tax_type, updated_at) values ('rawpin-comp', 'rawpin-rate', 'c', 0.1, 'TAX009', now() - interval '1 day')`)
    const outcome = await establishXeroPinRaw(db, NEW_ORG, { clearOwnerlessMapping: true })
    assert.equal(outcome.decision, 'clear')
    assert.equal(await setting(db, 'xero_expected_tenant_id'), NEW_ORG)
    assert.equal(await setting(db, 'xero_sales_account'), null)
    assert.equal(await setting(db, 'xero_sync_enabled'), null)
    assert.equal(await setting(db, 'xero_account_mapping_tenant_id'), NEW_ORG)
    assert.equal((await db.query(`select 1 from tax_rates where id = 'rawpin-rate' and accounting_tax_type is null`)).rowCount, 1)
    assert.equal((await db.query(`select 1 from accounting_accounts where id = 'rawpin-acct'`)).rowCount, 0)
    assert.equal((await db.query(`select 1 from tax_rate_components where accounting_tax_type is not null`)).rowCount, 0)
    assert.equal((await db.query(`select 1 from tax_rate_components where id = 'rawpin-comp' and updated_at > now() - interval '1 hour'`)).rowCount, 1, 'updated_at bumped')
  })
})

test('the refusal points at --clear-mapping, not at confirming the owner', { skip }, async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  await inRolledBackTransaction(async (db) => {
    await seedMapping(db, null)
    await assert.rejects(() => establishXeroPinRaw(db, NEW_ORG), /--clear-mapping/)
  })
})

test('outside a transaction the writer refuses before writing anything', { skip }, async () => {
  const { establishXeroPinRaw } = await import('@/lib/connectors/xero/raw-pin-establishment')
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  try {
    await assert.rejects(() => establishXeroPinRaw(db, NEW_ORG), /inside one transaction/)
  } finally {
    await db.end()
  }
})
