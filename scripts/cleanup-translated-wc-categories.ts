#!/usr/bin/env tsx
//
// Removes the unused IMS product categories that were made from TRANSLATIONS of
// WooCommerce categories (Polylang). The shop is only read. A category is deleted
// only if its path is that of a translated shop category and of no source-language
// one, no product is in it, nothing under it stays, no setting names it and no
// person created or edited it.
//
// Dry run by default: prints what would be deleted and what is kept, and why.
// Read that list: a category made in the product form or by a CSV import and never
// used looks the same as one the shop sync made. The dry run ends with a code that
// stands for exactly its list; only that list can be deleted. Requires DATABASE_URL and SETTINGS_ENCRYPTION_KEY.
//
//   tsx scripts/cleanup-translated-wc-categories.ts                 # dry run
//   tsx scripts/cleanup-translated-wc-categories.ts --apply <code>  # delete

import { db } from '../lib/db/index'
import { cleanupTranslatedWcCategories, type TranslatedCategoryRow } from '../lib/connectors/woocommerce/sync/translated-category-cleanup'

function line(row: TranslatedCategoryRow): string {
  return `  ${row.path}  [${row.languages.join(', ')}]  = ${row.sourceNames.join(' / ') || '(no source-language category)'}`
}

async function main() {
  const args = process.argv.slice(2)
  const apply = args[0] === '--apply'
  if (args.length !== (apply ? 2 : 0)) throw new Error('Use no argument for a dry run, or --apply <code> with the code the dry run printed.')
  console.log(`[cleanup-translated-wc-categories] mode: ${apply ? 'APPLY' : 'DRY RUN'}`)

  const result = await cleanupTranslatedWcCategories({ apply, confirm: args[1] })
  if (!result.ok) throw new Error(`Nothing was changed. ${result.error}`)

  const deleted = result.rows.filter((row) => row.keptBecause.length === 0)
  const kept = result.rows.filter((row) => row.keptBecause.length > 0)
  console.log(`Source language: ${result.sourceLanguage}. IMS categories matching a translation only: ${result.rows.length}.`)
  console.log(`\n${apply ? 'Deleted' : 'Would delete'} (${deleted.length}):   path  [languages]  = source-language name`)
  for (const row of deleted) console.log(line(row))
  console.log(`\nKept (${kept.length}):`)
  for (const row of kept) console.log(`${line(row)}\n      kept because: ${row.keptBecause.join('; ')}`)
  if (!apply) console.log('\nDRY RUN: nothing was written. Read the list, then re-run with --apply ' + result.digest + ' to delete exactly these.')
}

main()
  .then(async () => { await db.$disconnect(); process.exit(0) })
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
