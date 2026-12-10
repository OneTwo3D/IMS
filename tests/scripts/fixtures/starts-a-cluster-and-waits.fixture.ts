/**
 * A harness that starts a throwaway Postgres cluster and never stops it itself.
 *
 * Run only as a child process by tests/scripts/cluster-cleanup.test.ts. It prints the data directory, and (mode `wait`)
 * then idles until it is killed. Mode `exit` ends normally; mode `stop` stops its own cluster (the clean case).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { freePort, startCluster } from '../real-postgres-cluster'
import { scratchRoot } from '../../helpers/scratch-root'

async function main(): Promise<void> {
  const mode = process.env.CLUSTER_FIXTURE_MODE ?? 'exit'
  const root = mkdtempSync(join(scratchRoot(), 'ims-fixture-cluster-'))
  const cluster = startCluster(root, 'pg', await freePort(), '127.0.0.1')
  process.stdout.write(`DATA=${cluster.data}\n`)
  if (mode === 'stop') {
    cluster.stop()
    rmSync(root, { recursive: true, force: true })
  }
  if (mode === 'wait') setInterval(() => undefined, 1000)
}

void main()
