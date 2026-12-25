// What collation the database IMS runs on carries, and whether it is the one the code assumes.
//
// Most SQL in the tree resolves the DATABASE DEFAULT collation for lower()/upper()/ILIKE and for
// ORDER BY over text, and the TypeScript side assumes byte (code point) order and locale-free case
// folding. Only the void-mirror reconciliation statement pins COLLATE "C". Nothing else states what
// the default must be, so this is the one place that classifies it. Read by
// scripts/db-encoding-check.mjs (update.sh) and unit-tested without a database.
//
// Verdicts: `C_FAMILY` (the assumption holds), `NON_C <detail>` (a locale-driven default: unpinned
// folding and ordering follow it), `UNKNOWN <why>`. Advisory only: it never refuses.

export const COLLATION_PROBE_SQL = `SELECT coalesce(datcollate, to_jsonb(d)->>'datlocale') AS collate,
       coalesce(datctype, to_jsonb(d)->>'datlocale') AS ctype,
       to_jsonb(d)->>'datlocprovider' AS provider
  FROM pg_database d WHERE datname = current_database()`

const C_FAMILY = /^(?:c|posix|c\.utf-?8)$/i
// libc 'c'/'i'/'b' letters per pg_database.datlocprovider: b = builtin, c = libc, i = icu.
const PROVIDER_NAMES = { b: 'builtin', c: 'libc', i: 'icu' }

export function classifyDatabaseCollation(row) {
  if (!row) return 'UNKNOWN the collation of the current database could not be read'
  const collate = row.collate ?? null
  const ctype = row.ctype ?? null
  if (!collate || !ctype) return 'UNKNOWN the collation of the current database could not be read'
  const provider = row.provider ? (PROVIDER_NAMES[row.provider] ?? row.provider) : 'libc'
  // An ICU database with a C locale string still orders by ICU rules, so only libc/builtin count.
  const cFamily = C_FAMILY.test(collate) && C_FAMILY.test(ctype) && provider !== 'icu'
  return cFamily ? 'C_FAMILY' : `NON_C collate=${collate} ctype=${ctype} provider=${provider}`
}
