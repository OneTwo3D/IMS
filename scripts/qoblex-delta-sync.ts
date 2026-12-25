/**
 * Qoblex -> IMS delta sync for the parallel run. This version is a READ-ONLY DRY RUN: it classifies what changed in Qoblex after the opening-stock
 * cut-off and writes a report; it writes nothing to Qoblex or IMS. Run with --help.
 *
 *   QOBLEX_API_KEY=... npm run qoblex-delta-sync -- --out <new dir> [--since 2026-12-19T18:40:00Z]
 */
import process from 'node:process'
import { runDeltaSyncCli } from '../lib/qoblex-delta/cli'

runDeltaSyncCli(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
}).then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    process.stderr.write(`qoblex-delta-sync: internal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 5
  },
)
