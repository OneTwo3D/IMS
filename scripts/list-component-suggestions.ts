#!/usr/bin/env tsx
//
// Lists the products that look like parts never sold on their own, for a person to decide which to set to Component.
// Read only: it prints and changes nothing. Also works on a database that does not have the Component status yet.
//
//   tsx scripts/list-component-suggestions.ts > component-suggestions.tsv

import { db } from '../lib/db/index'
import { findComponentSuggestions } from './lib/component-suggestions'

async function main() {
  const rows = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    return findComponentSuggestions(tx)
  }, { timeout: 120_000, maxWait: 15_000 })
  const cell = (value: string) => value.replace(/[\t\r\n]+/g, ' ')
  console.log('SKU\tname\tcurrent status\twhy suggested')
  for (const row of rows) console.log([row.sku, row.name, row.status, row.why].map(cell).join('\t'))
  console.error(`${rows.length} product(s) suggested. Nothing was changed.`)
}

main()
  .then(() => process.exit(0))
  .catch((error) => { console.error('FAILED:', error); process.exit(1) })
