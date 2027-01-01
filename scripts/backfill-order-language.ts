#!/usr/bin/env tsx
//
// Existing shop orders have no language, and lines of orders placed in another language hold the shop's translated text where staff expect English.
// This reads each order's language from the shop, lists the lines that would change and, with --apply, writes them in IMS. It never writes to the
// shop. An order with an accounting invoice, a queued, held or owed posting, or a refund gets its language alone, no line of it changes, and it is
// listed with the reason. An order with a line that changed between planning and writing has nothing written, and the next run plans it again.
//
//   tsx scripts/backfill-order-language.ts            # dry run
//   tsx scripts/backfill-order-language.ts --apply    # write
//
// Requires DATABASE_URL and SETTINGS_ENCRYPTION_KEY (to read the stored WooCommerce credentials).

import { wcFetch } from '../lib/connectors/woocommerce/api'
import { applyOrderLanguageBackfill, planOrderLanguageBackfill } from '../lib/connectors/woocommerce/sync/order-language-backfill'

const APPLY = process.argv.includes('--apply')

async function main() {
  console.log(`[backfill-order-language] mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`)
  const { plans, skipped } = await planOrderLanguageBackfill((path, params) => wcFetch(path, params))
  console.log(`${plans.length} order(s) would get a language; ${plans.reduce((n, p) => n + p.lines.length, 0)} line(s) would change; ${skipped.length} order(s) listed below.`)
  for (const plan of plans) {
    for (const line of plan.lines) {
      console.log(`  CHANGE ${plan.reference} (${plan.language}): ${JSON.stringify(line.from)} -> ${JSON.stringify(line.to)}${line.customerDescription ? ` [customer: ${JSON.stringify(line.customerDescription)}]` : ''}`)
    }
  }
  for (const s of skipped) console.log(`  NOTE ${s.reference}: ${s.reason}`)
  if (!APPLY) {
    console.log('Dry run: nothing was written. Re-run with --apply to write.')
    return
  }
  const result = await applyOrderLanguageBackfill(plans)
  for (const s of result.skipped) console.log(`  NOTE ${s.reference}: ${s.reason}`)
  console.log(`Written: ${result.orders} order(s), ${result.lines} line(s); ${result.skipped.length} order(s) listed while writing.`)
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error('FAILED:', e instanceof Error ? e.message : e); process.exit(1) })
