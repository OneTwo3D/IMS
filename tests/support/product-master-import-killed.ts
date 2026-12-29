import { readFile } from 'node:fs/promises'

import { applyProductMasterImport } from '@/lib/domain/product-master/import/apply'
import { fixtureProductMasterTransport, productMasterReadPort, type ProductMasterFixtures } from '@/lib/domain/product-master/import/read'

/**
 * For tests/db/product-master-import.test.ts only: an import of the shop in the file named, whose process ends itself with SIGKILL at the first picture it would take. Terms and copies
 * are written by then, and nothing gets to tidy up.
 */
async function main() {
  const shop = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as ProductMasterFixtures
  await applyProductMasterImport(productMasterReadPort(fixtureProductMasterTransport(shop)), {
    shopHosts: ['shop.example.test'],
    ingest: async () => {
      process.kill(process.pid, 'SIGKILL')
      return new Promise<never>(() => {})
    },
  })
}

main().then(() => process.exit(0), () => process.exit(1))
