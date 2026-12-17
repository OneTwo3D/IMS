#!/usr/bin/env node
// =============================================================================
// Refuse to deploy while more than one warehouse is flagged "Default return warehouse".
// =============================================================================
// Migration 20261215150000_default_return_warehouse_unique adds a partial unique index and, rather than choose
// between flagged warehouses, aborts when there are several. By then scripts/deploy.sh has stopped the app and
// fenced the database (CONNECT revoked), so the only place the flag can be fixed -- the running app's
// Settings > Warehouses -- is gone. This check runs in the validate phase, BEFORE any writer is stopped, while the
// old build still serves, and refuses with the fix.
//
// Exit 0: zero or one flagged warehouse. Exit 1: several (the codes are named). Exit 2: the database could not be read (no answer; not "several").
// Read-only; connects through DATABASE_URL and nothing else.
// =============================================================================
import { config as loadDotenv } from 'dotenv'
import { establishStartupOptionByteSafety, nonAsciiStartupOptionCharacters } from '../lib/db/database-url-schema.mjs'
import { pgConnectionConfig, pinClientToMeasuredBackend } from '../lib/domain/wms/push-state-enum-query.mjs'
import { pathToFileURL } from 'node:url'

export const FLAGGED_QUERY = `SELECT "code" FROM "warehouses" WHERE "defaultReturnWarehouse" ORDER BY "code"`

/** Pure: the verdict and the operator text for the flagged codes. */
export function judgeFlaggedWarehouses(codes) {
  const list = Array.isArray(codes) ? codes : []
  if (list.length <= 1) return { ok: true, message: list.length === 1 ? `One default return warehouse is flagged (${list[0]}).` : 'No default return warehouse is flagged yet.' }
  return {
    ok: false,
    message:
      `Refusing to deploy: ${list.length} warehouses are flagged as the default return warehouse (${list.join(', ')}); there must be at most one, and the migration in this release aborts otherwise, after the app has been stopped and the database fenced. ` +
      'Fix it BEFORE deploying, on the running build: Settings > Warehouses, edit the warehouse returns belong in (the quarantine warehouse), tick "Default return warehouse" and save (the save clears the flag on the others). Then re-run the deploy.',
  }
}

/** Exit codes: 0 fine, 1 SEVERAL flagged (the deploy must not go on), 2 the database could not be read (nothing is known). */
export const EXIT_SEVERAL_FLAGGED = 1
export const EXIT_UNREADABLE = 2

async function main() {
  loadDotenv({ path: '.env.local', override: false, quiet: true })
  loadDotenv({ path: '.env', override: false, quiet: true })
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) {
    console.error('UNREADABLE: DATABASE_URL is not set, so the default return warehouse flags cannot be read.')
    process.exit(EXIT_UNREADABLE)
  }
  try {
    // The same connection the other release gates make: the URL's ?schema= pins search_path (pg does not apply it), the backend is the one measured, and a
    // connection that hangs gives up (scripts/check-wms-push-state-enum.mjs).
    if (nonAsciiStartupOptionCharacters(databaseUrl) !== '') await establishStartupOptionByteSafety(databaseUrl)
    const { Client } = await import('pg')
    const clientConfig = { ...pgConnectionConfig(databaseUrl), connectionTimeoutMillis: 10_000 }
    const client = pinClientToMeasuredBackend(new Client(clientConfig), clientConfig)
    let codes
    try {
      await client.connect()
      codes = (await client.query(FLAGGED_QUERY)).rows.map((row) => row.code)
    } finally {
      await client.end().catch(() => undefined)
    }
    const verdict = judgeFlaggedWarehouses(codes)
    if (verdict.ok) console.log(verdict.message)
    else { console.error(verdict.message); process.exitCode = EXIT_SEVERAL_FLAGGED }
  } catch (error) {
    console.error(`UNREADABLE: the default return warehouse flags could not be read (${error instanceof Error ? error.message : String(error)}). This says nothing about how many are flagged.`)
    process.exit(EXIT_UNREADABLE)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`UNREADABLE: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(EXIT_UNREADABLE)
  })
}
