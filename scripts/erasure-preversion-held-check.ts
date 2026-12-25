/**
 * PRE-DEPLOY CHECK for the held-back protection of person erasure. READ ONLY: it writes nothing and never calls WooCommerce.
 * Counts PENDING erasure requests that have held-back activity rows for a record but no saved `heldEmail:` key for it. Prints request ids and counts only (never an email or a name).
 * Exits 1 when any such request exists: back-fill is not possible (the hash of the email at the time is gone), so cancel and restart it, or check by hand (help-docs/erasure.md).
 *
 *   runuser -u ims -- env HOME=/tmp npx tsx scripts/erasure-preversion-held-check.ts
 */
import { db } from '@/lib/db'
import { findPreversionHeldRequests } from '@/lib/domain/erasure/preversion-held-check'

async function main() {
  const report = await findPreversionHeldRequests(db)
  console.log(`Open erasure requests: ${report.pending}. With held-back records that have no saved email hash: ${report.flagged.length}.`)
  for (const f of report.flagged) console.log(`  request ${f.requestId}: ${f.heldWithoutKey} held-back record(s) without a saved hash`)
  if (report.flagged.length > 0) {
    console.log('Cancel and restart each listed request (or check by hand that no held-back record shares an address or storefront account with the person) before deploying.')
    process.exitCode = 1
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'check failed')
    process.exitCode = 1
  })
  .finally(() => db.$disconnect())
