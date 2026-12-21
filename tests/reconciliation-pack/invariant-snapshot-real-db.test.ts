import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { runInvariantInOneSnapshot, type SnapshotClient, type SnapshotTx } from '@/lib/reconciliation-pack/invariant-snapshot'

/**
 * The binding proof against the REAL `lib/db` module (the other file injects `loadApplicationDb`): a run whose transaction
 * client really is what `db` forwards to gets the proof, and one that is not bound to it does not. No database is touched;
 * the transaction is a fake and `lib/db` never constructs a client because one is already on `globalThis.prisma`.
 *
 * Order matters: the module is cached after the first import, which is exactly what makes the second run an unbound one.
 */
const holder = globalThis as unknown as { prisma?: unknown }
afterEach(() => { delete holder.prisma })

function fakeClient(): SnapshotClient {
  const row = [{ isolation: 'repeatable read', read_only: 'on', snapshot: '812:812:' }]
  const tx: SnapshotTx = { $executeRawUnsafe: async () => 0, $queryRawUnsafe: async () => row }
  return { $transaction: async (fn) => await fn(tx) as never, $disconnect: async () => undefined }
}

test('a run bound to the transaction gets a non-null snapshot; one the application client is not bound to does not', async () => {
  const bound = await runInvariantInOneSnapshot(async () => ({ ok: true }), { client: fakeClient() }) as Record<string, unknown>
  assert.deepEqual(bound.snapshot, { isolation: 'repeatable read', readOnly: true, snapshot: '812:812:', boundToApplicationClient: true })

  delete holder.prisma
  // lib/db is now cached holding the FIRST run's transaction client; a second run's transaction is a different object.
  const unbound = await runInvariantInOneSnapshot(async () => ({ ok: true }), { client: fakeClient() }) as Record<string, unknown>
  assert.equal(unbound.snapshot, null)
})
