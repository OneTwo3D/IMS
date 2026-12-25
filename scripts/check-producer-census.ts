/**
 * Run the producer census over the whole tree (see scripts/producer-census.ts for what it does and
 * does not catch). Exits 1 with every failure listed, 2 when the census itself could not run.
 *
 *   npm run check:producer-census            report; non-zero on any failure
 *   tsx scripts/check-producer-census.ts --list   print every site found (to write declarations from)
 */
import { DECLARATIONS, EXCLUDED_OPERATIONS, NO_PRODUCER, SHADOW_RECORD_DECLARATIONS } from './producer-census-declarations'
import { formatCounts, reconcile, scanTree } from './producer-census'
import { formatWooCounts, runWooCensus } from './producer-census-woocommerce'
import { formatMintsoftCounts, runMintsoftCensus } from './producer-census-mintsoft'
import { formatShadowRecordCounts, runShadowRecordCensus } from './producer-census-shadow'

function main(): number {
  let scan
  try {
    scan = scanTree(process.cwd())
  } catch (error) {
    console.error(`producer census could not run: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  if (process.argv.includes('--list')) {
    for (const site of scan.sites) console.log(`${site.key}\t${site.file}:${site.line}`)
  }
  const report = reconcile({
    sites: scan.sites,
    declarations: DECLARATIONS,
    excludedOperations: EXCLUDED_OPERATIONS,
    noProducer: NO_PRODUCER,
    filesScanned: scan.filesScanned,
    sources: scan.sources,
  })
  console.log(formatCounts(report))
  // The WooCommerce half: what each WooCommerce writer does about the producer-side hold, and every raw WooCommerce write found.
  const woo = runWooCensus(process.cwd(), DECLARATIONS, new Set(scan.sites.map((site) => site.key)), NO_PRODUCER)
  console.log(formatWooCounts(woo.counts))
  // The Mintsoft half: what each Mintsoft writer does about the producer-side hold, the transport barrier, and the clearance every write carries.
  const mint = runMintsoftCensus(process.cwd(), DECLARATIONS, new Set(scan.sites.map((site) => site.key)))
  console.log(formatMintsoftCounts(mint.counts))
  // The shadow half: every shadow write reports its failure to outbound:status, or is declared with a reason.
  const shadow = runShadowRecordCensus(process.cwd(), SHADOW_RECORD_DECLARATIONS)
  console.log(formatShadowRecordCounts(shadow.counts))
  const failures = [...report.failures, ...woo.failures, ...mint.failures, ...shadow.failures]
  if (scan.filesScanned >= 800 && (woo.counts.seamFunctions === 0 || woo.counts.transportWrites === 0 || woo.counts.outboxEnqueueSites === 0)) {
    failures.push(`SUBJECT NOT REACHED: the WooCommerce census saw ${woo.counts.seamFunctions} seam function(s), ${woo.counts.transportWrites} transport write(s) and ${woo.counts.outboxEnqueueSites} outbox enqueue site(s); each must be above zero on this tree.`)
  }
  if (scan.filesScanned >= 800 && (mint.counts.seamFunctions === 0 || mint.counts.transportSites === 0 || mint.counts.writeCalls === 0 || mint.counts.consultCalls === 0)) {
    failures.push(`SUBJECT NOT REACHED: the Mintsoft census saw ${mint.counts.seamFunctions} seam function(s), ${mint.counts.transportSites} transport call(s), ${mint.counts.writeCalls} warehouse write call(s) and ${mint.counts.consultCalls} consultation(s); each must be above zero on this tree.`)
  }
  if (failures.length > 0) {
    console.error(`\nproducer census FAILED with ${failures.length} finding(s):\n`)
    for (const failure of failures) console.error(`  - ${failure}\n`)
    return 1
  }
  console.log('producer census: OK (every producer call site is declared; every declaration matches a site)')
  return 0
}

process.exitCode = main()
