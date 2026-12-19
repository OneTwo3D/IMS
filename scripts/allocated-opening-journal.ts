import { pathToFileURL } from 'node:url'
import { config } from 'dotenv'

// .env MUST load before lib/db is imported: that module builds its pg Pool from process.env.DATABASE_URL at IMPORT time.
config({ path: '.env.local', quiet: true })
config({ quiet: true })

/**
 * The Allocated Inventory opening journal at the Xero switch. Dry run by default; see lib/domain/accounting/allocated-opening-journal-cli.ts and the
 * "Allocated Inventory opening journal" section of help-docs/xero-sync.md.
 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  import('../lib/domain/accounting/allocated-opening-journal-cli').then(({ runAllocatedOpeningCli, ALLOCATED_OPENING_EXIT }) => runAllocatedOpeningCli().then((code) => process.exit(code), () => process.exit(ALLOCATED_OPENING_EXIT.failed)))
}
