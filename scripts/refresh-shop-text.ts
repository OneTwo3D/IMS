#!/usr/bin/env tsx
//
// Products imported before the shop's text was cleaned keep HTML codes ("&nbsp;") and one-line descriptions. This lists the names and descriptions
// that would change and, with --apply, writes them in IMS. It reads the shop and never writes to it; no status, price or stock figure changes.
// A text edited in IMS (or changed in the shop) since it was imported is listed separately and left alone.
//
//   tsx scripts/refresh-shop-text.ts            # dry run
//   tsx scripts/refresh-shop-text.ts --apply    # write
//
// Requires DATABASE_URL and SETTINGS_ENCRYPTION_KEY (to read the stored WooCommerce credentials).

import { wcFetch } from '../lib/connectors/woocommerce/api'
import { planShopTextRefresh } from '../lib/connectors/woocommerce/sync/shop-text-refresh'
import { applyShopTextRefresh, loadRefreshProducts } from '../lib/connectors/woocommerce/sync/shop-text-refresh-apply'

const APPLY = process.argv.includes('--apply')

async function main() {
  console.log(`[refresh-shop-text] mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`)
  const products = await loadRefreshProducts()
  const { changes, skipped } = await planShopTextRefresh(products, (path, params) => wcFetch(path, params))
  console.log(`${products.length} linked products; ${changes.length} text(s) would change; ${skipped.length} left alone.`)
  for (const c of changes) console.log(`  CHANGE ${c.sku} ${c.field}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`)
  for (const s of skipped) console.log(`  LEFT ${s.sku} ${s.field}: ${s.reason}`)
  if (!APPLY) {
    console.log('Dry run: nothing was written. Re-run with --apply to write.')
    return
  }
  console.log(`Written: ${await applyShopTextRefresh(changes)} of ${changes.length}.`)
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error('FAILED:', e instanceof Error ? e.message : e); process.exit(1) })
