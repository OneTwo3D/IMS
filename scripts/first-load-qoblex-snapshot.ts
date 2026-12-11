/**
 * First-load Qoblex snapshot: reads the incumbent Qoblex through its public API (GET only) and writes the native export files, column maps, a
 * first-load:prepare run manifest and a provenance record. Read-only: nothing is written to Qoblex or to IMS.
 *
 *   QOBLEX_API_KEY=... npm run first-load:qoblex-snapshot -- --out <new dir> [--ims-tax-rates <csv>] [--ims-fx-rates <csv>]
 *   npm run first-load:qoblex-snapshot -- --verify <dir>
 *
 * Exit codes (QOBLEX_SNAPSHOT_EXIT_CODE_TABLE in lib/first-load/qoblex-api/cli.ts, and docs/first-load-input-spec.md): run with --help to print them.
 */
import process from 'node:process'
import { runQoblexSnapshotCli } from '../lib/first-load/qoblex-api/cli'

runQoblexSnapshotCli(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
}).then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    process.stderr.write(`first-load-qoblex-snapshot: internal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 5
  },
)
