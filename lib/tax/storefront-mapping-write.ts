/**
 * THE ONE WAY TO CHANGE A STOREFRONT TAX-RATE MAPPING ROW WITHOUT KEEPING AN OWNERSHIP STAMP IT NO LONGER EARNS.
 *
 * A mapping row of the storefront connector may carry `storeIdentity`: the stamp the operator's adoption step (or the tax-rate writer itself) put there to say "this WooCommerce rate id, in this
 * store, is this IMS rate, and it was this rate when I looked" (lib/connectors/woocommerce/tax-rate-plan.ts, THE OWNERSHIP RULE). The stamp is only worth anything while the row still says
 * what it was stamped for. So every writer that changes a stamped row's mapped IMS rate (`taxRateId`) or any identity snapshot field (name, country, percent, class: `sameRateIdentity`)
 * CLEARS the stamp IN THE SAME WRITE, and the row counts as MAPPING_NOT_ADOPTED until the operator re-adopts it. A write that changes nothing of that keeps the stamp; a row it creates is born
 * unstamped. (Without this an owner who replaces WooCommerce rate 10 by another and imports would get a still-stamped row with a fresh snapshot, and the planner could delete rate 10.)
 *
 * THE DECISION IS MADE BY THE DATABASE, IN THE WRITE ITSELF, never from a row read earlier: the upsert is ONE `INSERT ... ON CONFLICT DO UPDATE` whose `store_identity` is
 * `CASE WHEN <the row as it is when the update runs still means what it was stamped for> THEN <its stamp> ELSE NULL END`, and the re-point (and the guarded overwrite of a row read earlier) is one `UPDATE` with the same shape. PostgreSQL locks
 * the row at the conflict and evaluates the CASE against its latest committed version, so a row another transaction creates and adopts (or re-points) first is judged as that transaction left it.
 * The CASE guards the stamp against every writer (it needs nothing from them); the shared apply lock (lockStorefrontMappingWrites) is a second, separate thing: it keeps writers out of a
 * RUNNING APPLY, whose send cannot be undone, and the census requires every writer to take it. The absent row needs no special case (a created row is unstamped; a row that appears meanwhile hits the conflict branch and is judged by the CASE).
 * The SQL comparison mirrors `sameRateIdentity` (R13's comparisons) and is stricter in every case it differs from it (it can only clear more); a differential test pins that.
 *
 * The census (tests/tax/storefront-mapping-writers-census.test.ts) lists every writer of the table and fails on one that does not use this or clear the stamp itself.
 */

import { Prisma } from '@/app/generated/prisma/client'

import { WOO_TAX_RATE_WRITE_LOCK_KEY } from '@/lib/db/advisory-locks'
import { identityOfMapping, sameRateIdentity } from '@/lib/connectors/woocommerce/tax-rate-plan'

export type StorefrontMappingFields = {
  externalName: string
  externalCountry: string | null
  /** Percent as text. */
  externalRatePct: string
  externalClass: string | null
  taxRateId: string
}

export type StorefrontMappingClient = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>

/**
 * THE APPLY LOCK, TAKEN BY EVERY WRITER OF THE TABLE. The tax-rate writer's apply holds WOO_TAX_RATE_WRITE_LOCK_KEY exclusively for its whole run and re-reads the ownership it rests on
 * immediately before each send; this takes the same key SHARED until the caller's transaction ends, so no mapping write can land between that re-read and the send. Call it as the FIRST
 * statement of the transaction (before any row lock, so a waiting writer holds nothing the apply needs). `tx` must be a real transaction: outside one the lock is released at once.
 */
export async function lockStorefrontMappingWrites(tx: Pick<StorefrontMappingClient, '$executeRaw'>): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${WOO_TAX_RATE_WRITE_LOCK_KEY}::bigint)`
}

/** Whether a stamped row still means what it was stamped for after `merged` replaces `existing`: same IMS rate, same four identity fields. (The SQL below is the same rule.) */
export function mappingKeepsStamp(existing: StorefrontMappingFields, merged: StorefrontMappingFields): boolean {
  const asRow = (f: StorefrontMappingFields) => ({ externalTaxRateId: '', storeIdentity: null, ...f })
  return existing.taxRateId === merged.taxRateId && sameRateIdentity(identityOfMapping(asRow(existing)), identityOfMapping(asRow(merged)))
}

const T = Prisma.raw('shopping_tax_rate_mappings')
const norm = (column: Prisma.Sql) => Prisma.sql`lower(regexp_replace(regexp_replace(${column}, '^\\s+|\\s+$', '', 'g'), '\\s+', ' ', 'g'))`
const country = (column: Prisma.Sql) => Prisma.sql`(CASE upper(regexp_replace(coalesce(${column}, ''), '^\\s+|\\s+$', '', 'g')) WHEN 'UK' THEN 'GB' WHEN 'EL' THEN 'GR' ELSE upper(regexp_replace(coalesce(${column}, ''), '^\\s+|\\s+$', '', 'g')) END)`
const klass = (column: Prisma.Sql) => Prisma.sql`(CASE WHEN regexp_replace(coalesce(${column}, ''), '^\\s+|\\s+$', '', 'g') = '' THEN 'standard' ELSE lower(regexp_replace(${column}, '^\\s+|\\s+$', '', 'g')) END)`

/** SQL: the row (`old`) still means what it was stamped for after being replaced by `incoming` (the same IMS rate and name, country, percent and class all equal as R13 compares them). */
function sameMeaning(old: (c: string) => Prisma.Sql, incoming: (c: string) => Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(${old('"taxRateId"')} = ${incoming('"taxRateId"')}
    AND ${norm(old('"externalName"'))} = ${norm(incoming('"externalName"'))}
    AND ${country(old('"externalCountry"'))} = ${country(incoming('"externalCountry"'))}
    AND ${old('"externalRatePct"')} = ${incoming('"externalRatePct"')}
    AND ${klass(old('"externalClass"'))} = ${klass(incoming('"externalClass"'))})`
}
const oldCol = (c: string) => Prisma.sql`${T}.${Prisma.raw(c)}`
const newCol = (c: string) => Prisma.sql`EXCLUDED.${Prisma.raw(c)}`

/** The guarded overwrite: ONE conditional UPDATE of the row as it was read (it still names `guard.taxRateId`); no row = no result row. */
function guardedUpdateSql(key: { connector: string; externalTaxRateId: string }, fields: StorefrontMappingFields, guard: { taxRateId: string }, seen: Prisma.Sql): Prisma.Sql {
  // The incoming value of each compared column, as a typed parameter (the UPDATE has no EXCLUDED row).
  const incoming = (c: string): Prisma.Sql => {
    switch (c) {
      case '"taxRateId"': return Prisma.sql`${fields.taxRateId}::text`
      case '"externalName"': return Prisma.sql`${fields.externalName}::text`
      case '"externalCountry"': return Prisma.sql`${fields.externalCountry}::text`
      case '"externalRatePct"': return Prisma.sql`${fields.externalRatePct}::numeric`
      case '"externalClass"': return Prisma.sql`${fields.externalClass}::text`
      default: throw new Error(`unexpected mapping column ${c}`)
    }
  }
  return Prisma.sql`
    UPDATE ${T} SET
      "externalName" = ${fields.externalName}, "externalCountry" = ${fields.externalCountry}, "externalRatePct" = ${fields.externalRatePct}::numeric, "externalClass" = ${fields.externalClass},
      "taxRateId" = ${fields.taxRateId}, "updatedAt" = now(), last_seen_in_store_at = ${seen},
      store_identity = CASE WHEN ${sameMeaning(oldCol, incoming)} THEN store_identity ELSE NULL END
    WHERE connector = ${key.connector} AND "externalTaxRateId" = ${key.externalTaxRateId} AND "taxRateId" = ${guard.taxRateId}
    RETURNING false AS created`
}

/** The upsert: INSERT, and on a conflict either DO NOTHING (`absent`: a row that appeared meanwhile is not touched) or overwrite it. */
function insertSql(key: { connector: string; externalTaxRateId: string }, fields: StorefrontMappingFields, absent: boolean, seen: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    INSERT INTO ${T} (id, connector, "externalTaxRateId", "externalName", "externalCountry", "externalRatePct", "externalClass", "taxRateId", "createdAt", "updatedAt", last_seen_in_store_at)
    VALUES (gen_random_uuid()::text, ${key.connector}, ${key.externalTaxRateId}, ${fields.externalName}, ${fields.externalCountry}, ${fields.externalRatePct}::numeric, ${fields.externalClass}, ${fields.taxRateId}, now(), now(), ${seen})
    ON CONFLICT (connector, "externalTaxRateId") ${absent ? Prisma.sql`DO NOTHING` : Prisma.sql`DO UPDATE SET
      "externalName" = EXCLUDED."externalName",
      "externalCountry" = EXCLUDED."externalCountry",
      "externalRatePct" = EXCLUDED."externalRatePct",
      "externalClass" = EXCLUDED."externalClass",
      "taxRateId" = EXCLUDED."taxRateId",
      "updatedAt" = now(),
      last_seen_in_store_at = ${seen},
      store_identity = CASE WHEN ${sameMeaning(oldCol, newCol)} THEN ${T}.store_identity ELSE NULL END`}
    RETURNING (xmax = 0) AS created`
}

function upsertSql(key: { connector: string; externalTaxRateId: string }, fields: StorefrontMappingFields, guard: { taxRateId: string } | 'absent' | undefined, seenInStoreAt: Date | null | undefined): Prisma.Sql {
  if (seenInStoreAt === null && guard !== 'absent') throw new Error('a null seenInStoreAt (no store evidence) is only for the insert-if-absent write: an overwrite would erase real evidence')
  const seen = seenInStoreAt === null ? Prisma.sql`NULL` : seenInStoreAt === undefined ? Prisma.sql`now()` : Prisma.sql`(${seenInStoreAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')`
  return guard !== undefined && guard !== 'absent' ? guardedUpdateSql(key, fields, guard, seen) : insertSql(key, fields, guard === 'absent', seen)
}

/**
 * Creates the mapping row of (connector, externalTaxRateId) from `fields`, or overwrites it. It is the WooCommerce import's write of a rate it just READ from the store, so it also stamps
 * `last_seen_in_store_at` (the readiness check's evidence that a store id the tax writer deleted is back); the re-point and every other writer leave that column alone. A created row is unstamped. An existing row keeps its stamp only if the overwrite changes nothing
 * of what it was stamped for; otherwise the stamp is cleared by this same statement.
 */
export async function upsertStorefrontTaxMapping(
  tx: StorefrontMappingClient,
  key: { connector: string; externalTaxRateId: string },
  fields: StorefrontMappingFields,
  /**
   * THE GUARD OF A WRITER THAT DECIDED FROM A ROW IT READ EARLIER: `{ taxRateId }` writes only if the existing row still names that IMS rate (a plain conditional UPDATE: no such row, or a row that
   * names another rate, is `applied: false`, so a row removed meanwhile is NOT re-created); `'absent'` only if there is no row (an INSERT ... ON CONFLICT DO NOTHING). Otherwise nothing is written.
   * Without a guard the write is unconditional, as before.
   * LOCKS: a guarded UPDATE takes the row lock of the row it finds (FOR UPDATE strength, to the caller's commit) and re-checks its condition against the committed version; an unguarded upsert that
   * hits a conflicting row locks it the same way, even when a DO UPDATE condition is false. The caller must have taken every tax_rates row lock it needs BEFORE calling (lib/tax/writable-tax-rate.ts,
   * TAX RATE ROW LOCK ORDER): this is where its one mapping row lock is taken.
   */
  guard?: { taxRateId: string } | 'absent',
  /** When the store's rate list this write rests on was FETCHED (the importer passes it): stamped as last_seen_in_store_at instead of the write time, so an import whose list predates a writer DELETE cannot look like proof that the id is back. `null` (only with the 'absent' guard) records NO store evidence: the operator typed the rate by hand. */
  seenInStoreAt?: Date | null,
): Promise<{ created: boolean; applied: boolean }> {
  await lockStorefrontMappingWrites(tx)
  const rows = await tx.$queryRaw<Array<{ created: boolean }>>(upsertSql(key, fields, guard, seenInStoreAt))
  return { created: rows[0]?.created === true, applied: rows.length === 1 }
}

/** Re-points the existing mapping row at another IMS rate. The row keeps its stamp only if it is the same IMS rate; otherwise the stamp is cleared by this same statement. No such row is an error. */
export async function repointStorefrontTaxMapping(
  tx: StorefrontMappingClient,
  key: { connector: string; externalTaxRateId: string },
  taxRateId: string,
): Promise<void> {
  await lockStorefrontMappingWrites(tx)
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    UPDATE ${T} SET "taxRateId" = ${taxRateId}, "updatedAt" = now(),
      store_identity = CASE WHEN "taxRateId" = ${taxRateId} THEN store_identity ELSE NULL END
    WHERE connector = ${key.connector} AND "externalTaxRateId" = ${key.externalTaxRateId}
    RETURNING id`)
  if (rows.length !== 1) throw new Error(`no storefront tax-rate mapping for ${key.connector} rate ${key.externalTaxRateId}`)
}
