import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { liveMintsoftBookedInAsnRef } from '@/tests/helpers/live-mintsoft-asn-ref'
import { config } from 'dotenv'

/**
 * 6oyu.19 / Codex round-9 MEDIUM-1 — THE TRANSFER/ASN DEADLOCK CYCLE.
 *
 * THE DEFECT. `receiveTransfer` locks `stock_transfers` and then — since round 6 of
 * this branch, via `absorbWmsSnapshotCreditIntoQtyReceived` — WRITES the line's
 * `wms_asn_line_maps` rows. The WMS webhook book-in locked those same ASN rows first
 * and reached `stock_transfers` only inside its receipt loop. Two transactions over
 * one transfer in opposite orders is a deadlock, which PostgreSQL breaks by aborting
 * one of them: a manual receipt or a webhook book-in is simply lost.
 *
 * Round 8 examined `receiveTransfer`, saw only reads of the ASN rows, and concluded
 * the branch was safe. That was true of the code the branch INHERITED and false of
 * the code it shipped — the round-6 write is what made `receiveTransfer` a
 * transfer→ASN path.
 *
 * ═════════════════════════════════════════════════════════════════════════════
 * WHAT THESE TESTS ARE ABOUT: LOCK ACQUISITION, NOT SOURCE TEXT.
 *
 * Three previous rounds argued the ordering from comments, and the comments were
 * wrong in both directions — round 7 asserted ASN-then-transfer was safe, round 8
 * asserted no lock could be taken at all. A source scanner would have agreed with
 * whichever comment was current. So nothing here reads the source.
 *
 * THE TRIPWIRE. To decide whether a path takes `stock_transfers` before
 * `wms_asn_line_maps`, hold the transfer row from another session and start the
 * path. It blocks. Then ask, from a THIRD session, whether the ASN row is still
 * lockable — `FOR UPDATE NOWAIT`, which raises 55P03 rather than waiting:
 *
 *   · lockable        → the path had not touched the ASN row before blocking on the
 *                       transfer, i.e. it takes the transfer FIRST. Conforms.
 *   · 55P03 refused   → the path is sitting on the ASN row while it waits for the
 *                       transfer, i.e. ASN FIRST. That is the cycle.
 *
 * This is a property of the locks the path actually took, observed from outside it.
 * A refactor that reorders the statements changes the answer; a refactor that only
 * rewrites the comments cannot.
 *
 * Needs a real PostgreSQL: row-lock ordering, NOWAIT and deadlock detection are all
 * properties of the database.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/domain/wms/mutation-audit', {
  namedExports: { recordWmsMutationEvent: async () => {} },
})
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/fulfillment/backorder-allocator', {
  namedExports: { allocateBackordersForProducts: async () => ({}) },
})
mock.module('@/lib/fulfillment/overallocation-rebalancer', {
  namedExports: { releaseOverallocations: async () => ({}) },
})

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
  }
  return process.env.DATABASE_URL
}

const LINE_QTY = 10
const UNIT_COST = 5
/** Long enough to survive a loaded box, short enough to fail rather than hang. */
const BLOCK_WAIT_MS = 15000

type RawClient = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
  release?: () => void
  end: () => Promise<void>
}

/** A dedicated connection, so a lock this session takes is genuinely its own. */
async function rawSession(databaseUrl: string): Promise<RawClient> {
  const { default: pg } = await import('pg')
  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  return client as unknown as RawClient
}

/**
 * ══════════════════════════════════════════════════════════════════════════════
 * THE WAIT, AND WHY IT IS WRITTEN THIS WAY (6oyu.19, Codex round-10 HIGH-3)
 * ══════════════════════════════════════════════════════════════════════════════
 *
 * Every tripwire in this file works by holding a row, starting the path, waiting for
 * the path to BLOCK on that row, and then asking a third session what else the path
 * is holding. The wait is therefore load-bearing: probe too early and the path has
 * not reached its first lock, the row under the NOWAIT probe is free for the wrong
 * reason, and the tripwire reports "conforms" about a path it never observed.
 *
 * ROUND 9's WAIT COUNTED LOCK-BLOCKED BACKENDS in the database and returned when the
 * count rose above a baseline. That is an adjacent property, not the property: `npm
 * run test:concurrency` runs every file in `tests/concurrency/` as its own process
 * against ONE database, so any other file that parks a session on a row raises the
 * count and releases this file's probe early. The proof of the false positive is a
 * test in this file — `the wait is tied to THIS blocker` below — which stands up an
 * unrelated blocked pair and shows the round-9 predicate satisfied by it while
 * nothing at all is running against the fixture under test.
 *
 * THE WAIT BELOW NAMES BOTH ENDS instead of counting:
 *
 *   · WHICH BACKEND — `pg_blocking_pids(pid)` must contain the pid of the session
 *     THIS test parked. That session holds one row of one fixture, whose ids are
 *     unique to this test, so no other file's backend can be blocked by it.
 *   · ON WHAT — the blocked backend's current statement must name the table the
 *     tripwire is holding. A path blocked somewhere else entirely is not the
 *     observation the tripwire needs, and this is what says so.
 *
 * It returns the pid it identified, so a caller that needs the NEXT link — "and now
 * the backend blocked by THAT one" — walks the chain rather than counting again.
 */

type BlockedBackend = { pid: number; query: string }

/** This session's own backend pid: the identity a wait is tied to. */
async function backendPid(session: RawClient): Promise<number> {
  const { rows } = await session.query('SELECT pg_backend_pid()::int AS pid')
  return Number(rows[0]!.pid)
}

/**
 * Every backend this database currently reports as blocked by one of `blockerPids`.
 *
 * `pg_stat_activity.query` is only readable for backends belonging to the SAME role
 * (or to a superuser / pg_read_all_stats member). Every session in this file connects
 * with the one DATABASE_URL, so the statement text is visible. If that ever stops
 * being true the `waitingOn` filter matches nothing and the wait fails loudly on its
 * budget — the one direction a broken probe is allowed to fail in.
 */
async function backendsBlockedBy(probe: RawClient, blockerPids: number[]): Promise<BlockedBackend[]> {
  const { rows } = await probe.query(
    `SELECT a.pid::int AS pid, coalesce(a.query, '') AS query
       FROM pg_stat_activity a
      WHERE a.datname = current_database()
        AND a.pid <> pg_backend_pid()
        AND NOT (a.pid = ANY($1::int[]))
        AND a.wait_event_type = 'Lock'
        AND pg_blocking_pids(a.pid) && $1::int[]
      ORDER BY a.pid`,
    [blockerPids],
  )
  return rows.map((row) => ({ pid: Number(row.pid), query: String(row.query) }))
}

/**
 * Block until a backend blocked BY one of `blockedBy` is waiting on a statement that
 * mentions `waitingOn`, and return it. Never a sleep, and never a population count.
 */
async function waitForBlockedBackend(probe: RawClient, params: {
  blockedBy: number[]
  waitingOn: RegExp
  /** Backends already identified in this chain, which must not be re-reported. */
  exclude?: number[]
  budgetMs?: number
  describe: string
}): Promise<BlockedBackend> {
  const exclude = params.exclude ?? []
  const deadline = Date.now() + (params.budgetMs ?? BLOCK_WAIT_MS)
  for (;;) {
    const blocked = (await backendsBlockedBy(probe, params.blockedBy))
      .filter((backend) => !exclude.includes(backend.pid) && params.waitingOn.test(backend.query))
    if (blocked.length > 0) return blocked[0]!
    if (Date.now() > deadline) {
      throw new Error(
        `${params.describe}: no backend blocked by ${params.blockedBy.join('/')} was waiting on `
        + `${params.waitingOn} within the wait budget. The path under test never reached that row lock, so `
        + 'this tripwire would prove nothing about acquisition order.',
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/**
 * THE ROUND-9 PREDICATE, kept only as the negative control.
 *
 * Nothing waits on this any more. It survives because the test that proves the new
 * wait is specific has to be able to show the old one firing on a backend that has
 * nothing to do with the path under test, and the only honest way to show that is to
 * evaluate the round-9 predicate itself.
 */
async function lockBlockedBackendPids(probe: RawClient): Promise<number[]> {
  const { rows } = await probe.query(
    `SELECT pid::int AS pid
       FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND pid <> pg_backend_pid()`,
  )
  return rows.map((row) => Number(row.pid))
}

/**
 * A dispatched (IN_TRANSIT) transfer with a frozen snapshot and an OPEN ASN — the
 * state a WMS-fulfilled transfer sits in between dispatch and book-in.
 */
async function seedDispatchedTransferWithOpenAsn(
  label: string,
  options: { sourceStockLevel?: boolean; destinationStockLevel?: boolean } = {},
) {
  const { db } = await import('@/lib/db')

  const uid = `${Date.now().toString(36)}${Math.floor(Math.random() * 1_679_616).toString(36).padStart(4, '0')}`.toUpperCase()
  const tag = `R9LO-${label}-${process.pid}-${uid}`
  const product = await db.product.create({
    data: { sku: tag, name: `r9 lock order ${label}`, type: 'SIMPLE', countryOfOrigin: 'CN' },
    select: { id: true },
  })
  const source = await db.warehouse.create({
    data: { code: `R9${uid}S`, name: `${tag} source`, type: 'STANDARD' },
    select: { id: true, code: true, name: true },
  })
  const destination = await db.warehouse.create({
    data: { code: `R9${uid}D`, name: `${tag} dest`, type: 'STANDARD' },
    select: { id: true, code: true, name: true },
  })

  const sourceLayer = await db.costLayer.create({
    data: {
      productId: product.id,
      warehouseId: source.id,
      receivedQty: `${LINE_QTY}.000000`,
      remainingQty: '0.000000',
      unitCostBase: UNIT_COST,
    },
    select: { id: true },
  })
  const snapshot = [{ costLayerId: sourceLayer.id, qty: `${LINE_QTY}.000000`, unitCostBase: `${UNIT_COST}.000000` }]

  const transfer = await db.stockTransfer.create({
    data: {
      reference: tag,
      fromWarehouseId: source.id,
      toWarehouseId: destination.id,
      status: 'IN_TRANSIT',
      dispatchedAt: new Date(),
      lines: {
        create: [{
          productId: product.id,
          sku: tag,
          productName: `r9 lock order ${label}`,
          qty: `${LINE_QTY}.0000`,
          qtyReceived: '0.0000',
          costLayerSnapshot: snapshot,
        }],
      },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const transferLineId = transfer.lines[0]!.id

  // Materialised so another session can hold it FOR UPDATE. The cancellation path
  // locks the SOURCE stock level after its transfer and ASN locks, which is the only
  // place a test can park it while it still holds those two.
  if (options.sourceStockLevel) {
    await db.stockLevel.create({
      data: { productId: product.id, warehouseId: source.id, quantity: '0' },
      select: { productId: true },
    })
  }
  if (options.destinationStockLevel) {
    await db.stockLevel.create({
      data: { productId: product.id, warehouseId: destination.id, quantity: '0' },
      select: { productId: true },
    })
  }

  const asn = await db.wmsAsnMap.create({
    data: {
      connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture row, not a core flow branch
      externalAsnId: tag,
      sourceType: 'STOCK_TRANSFER',
      sourceId: transfer.id,
      warehouseId: destination.id,
      status: 'OPEN',
      lines: {
        create: [{
          externalAsnLineId: `${tag}-1`,
          sourceType: 'STOCK_TRANSFER_LINE',
          sourceLineId: transferLineId,
          productId: product.id,
          sku: tag,
          expectedQty: `${LINE_QTY}.0000`,
        }],
      },
    },
    select: { id: true, lines: { select: { id: true, externalAsnLineId: true } } },
  })

  const binding = {
    id: `binding-${tag}`,
    connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture value, not a core flow branch
    active: true,
    externalWarehouseId: '1',
    stockSyncMode: 'ALIGN_TO_WMS' as const,
    syncFrequencyMinutes: 60,
    discrepancyThresholds: null,
    reportRecipients: [],
    alignmentConfirmedAt: new Date(),
    alignDownReasonId: null,
    warehouseId: destination.id,
    lastStockSyncAt: null,
    connection: { active: true },
    warehouse: destination,
  }

  return {
    db,
    tag,
    product,
    source,
    destination,
    transfer,
    transferLineId,
    asn,
    asnLineMapId: asn.lines[0]!.id,
    externalAsnLineId: asn.lines[0]!.externalAsnLineId,
    binding,
  }
}

/** Drive the real webhook book-in for the whole seeded line. */
async function runBookedIn(seeded: Awaited<ReturnType<typeof seedDispatchedTransferWithOpenAsn>>) {
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const event = await seeded.db.wmsInboundReceiptEvent.create({
    data: {
      connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture row, not a core flow branch
      externalEventId: `${seeded.tag}-evt-${Math.random().toString(36).slice(2, 8)}`,
      externalAsnId: seeded.tag,
      payload: { asnId: seeded.tag },
    },
    select: { id: true },
  })
  return processBookedInEvent(event.id, {
    // o3d-btiw: built from a LIVE-SHAPED Mintsoft body through the real normalizer, not fabricated.
    fetchRemoteAsn: async () => liveMintsoftBookedInAsnRef({
      externalAsnId: seeded.tag,
      externalLineId: seeded.externalAsnLineId,
      sourceLineId: seeded.transferLineId,
      sku: seeded.tag,
      expectedQty: LINE_QTY,
      bookedQty: LINE_QTY,
    }),
  })
}

/**
 * THE TRIPWIRE. Returns whether `run` acquired `stock_transfers` before
 * `wms_asn_line_maps`.
 *
 * The blocker holds the transfer row for the whole measurement, so `run` cannot get
 * past its transfer lock; the question is only whether it had already taken the ASN
 * row on the way there.
 */
async function acquiresTransferBeforeAsnLine(params: {
  databaseUrl: string
  transferId: string
  asnLineMapId: string
  run: () => Promise<unknown>
}): Promise<{ transferFirst: boolean; runOutcome: unknown; runError: unknown }> {
  const blocker = await rawSession(params.databaseUrl)
  const probe = await rawSession(params.databaseUrl)
  try {
    const blockerPid = await backendPid(blocker)
    await blocker.query('BEGIN')
    await blocker.query('SELECT id FROM stock_transfers WHERE id = $1 FOR UPDATE', [params.transferId])

    let runOutcome: unknown = null
    let runError: unknown = null
    const running = params.run().then(
      (value) => { runOutcome = value },
      (error) => { runError = error },
    )

    // THE path is now genuinely waiting on THE transfer row THIS blocker holds —
    // both halves named, so no other file's parked session can release the probe
    // (Codex round-10 HIGH-3).
    await waitForBlockedBackend(probe, {
      blockedBy: [blockerPid],
      waitingOn: /stock_transfers/i,
      describe: 'transfer-before-ASN tripwire',
    })

    let transferFirst: boolean
    await probe.query('BEGIN')
    try {
      await probe.query(
        'SELECT id FROM wms_asn_line_maps WHERE id = $1 FOR UPDATE NOWAIT',
        [params.asnLineMapId],
      )
      // Free: the path never touched it before blocking on the transfer.
      transferFirst = true
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== '55P03') throw error
      // Held by the path while it waits for the transfer: ASN row first.
      transferFirst = false
    }
    await probe.query('ROLLBACK')

    await blocker.query('ROLLBACK')
    await running
    return { transferFirst, runOutcome, runError }
  } finally {
    await blocker.end().catch(() => {})
    await probe.end().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// THE CYCLE ITSELF, with real code on one side
// ---------------------------------------------------------------------------

test(
  'the webhook book-in does not deadlock against a transfer-then-ASN writer (Codex r9 MEDIUM-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // THE TWO STATEMENTS THE BLOCKER ISSUES ARE `receiveTransfer`'S OWN, in its
    // order: lock `stock_transfers`, then take the line's `wms_asn_line_maps` rows
    // (which it does by UPDATEing them through
    // `absorbWmsSnapshotCreditIntoQtyReceived`). The real webhook book-in runs on the
    // other side.
    //
    // BEFORE THE FIX this is a true cycle and PostgreSQL breaks it: the book-in holds
    // the ASN rows and waits for the transfer, the blocker holds the transfer and
    // waits for the ASN rows, and one of the two dies with SQLSTATE 40P01.
    //
    // AFTER THE FIX the book-in takes the transfer FIRST, so it is blocked holding
    // nothing and the blocker's second statement is uncontended.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('cycle')

    const blocker = await rawSession(databaseUrl)
    const probe = await rawSession(databaseUrl)
    let bookedInOutcome: unknown = null
    let bookedInError: unknown = null
    let blockerError: unknown = null

    try {
      const blockerPid = await backendPid(blocker)
      await blocker.query('BEGIN')
      await blocker.query('SELECT id FROM stock_transfers WHERE id = $1 FOR UPDATE', [seeded.transfer.id])

      const running = runBookedIn(seeded).then(
        (value) => { bookedInOutcome = value },
        (error) => { bookedInError = error },
      )
      await waitForBlockedBackend(probe, {
        blockedBy: [blockerPid],
        waitingOn: /stock_transfers/i,
        describe: 'deadlock-cycle probe',
      })

      // The second half of the cycle. On the old order this is where Postgres has to
      // choose a victim.
      try {
        await blocker.query(
          `SELECT id FROM wms_asn_line_maps WHERE id = $1 FOR UPDATE`,
          [seeded.asnLineMapId],
        )
      } catch (error) {
        blockerError = error
      }
      await blocker.query('ROLLBACK').catch(() => {})
      await running
    } finally {
      await blocker.end().catch(() => {})
      await probe.end().catch(() => {})
    }

    const blockerCode = (blockerError as { code?: string } | null)?.code ?? null
    const bookedInMessage = bookedInError instanceof Error ? bookedInError.message : String(bookedInError ?? '')

    assert.notEqual(
      blockerCode,
      '40P01',
      'the transfer-then-ASN writer was chosen as the deadlock victim — the cycle is still open',
    )
    assert.ok(
      !/deadlock detected/i.test(bookedInMessage),
      `the webhook book-in died of a deadlock instead: ${bookedInMessage}`,
    )
    assert.equal(blockerError, null, `the ASN lock must be uncontended, got ${String(blockerError)}`)

    // And the book-in itself must have completed rather than merely not deadlocked —
    // otherwise this test would pass on a path that failed for some other reason
    // before ever taking a lock.
    assert.equal(
      (bookedInOutcome as { status?: string } | null)?.status,
      'processed',
      `the book-in must still succeed: ${JSON.stringify(bookedInOutcome)} / ${bookedInMessage}`,
    )
  },
)

test(
  'and the OPPOSITE orders really do deadlock — the test above is not vacuous (Codex r9)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // If PostgreSQL did not abort a transaction over these two rows taken in
    // opposite orders, the test above would pass no matter what the book-in did, and
    // the whole lock order would be ceremony. Two raw sessions, one row each, then
    // each reaches for the other's.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('cyclereal')

    const first = await rawSession(databaseUrl)
    const second = await rawSession(databaseUrl)
    let firstError: unknown = null
    let secondError: unknown = null
    try {
      await first.query('BEGIN')
      await second.query('BEGIN')
      // TRANSFER → ASN (the receipt paths' order)
      await first.query('SELECT id FROM stock_transfers WHERE id = $1 FOR UPDATE', [seeded.transfer.id])
      // ASN → TRANSFER (the order booked-in reconciliation used to take)
      await second.query('SELECT id FROM wms_asn_line_maps WHERE id = $1 FOR UPDATE', [seeded.asnLineMapId])

      const firstWaits = first.query(
        'SELECT id FROM wms_asn_line_maps WHERE id = $1 FOR UPDATE',
        [seeded.asnLineMapId],
      ).catch((error: unknown) => { firstError = error })
      const secondWaits = second.query(
        'SELECT id FROM stock_transfers WHERE id = $1 FOR UPDATE',
        [seeded.transfer.id],
      ).catch((error: unknown) => { secondError = error })

      await Promise.all([firstWaits, secondWaits])
      await first.query('ROLLBACK').catch(() => {})
      await second.query('ROLLBACK').catch(() => {})
    } finally {
      await first.end().catch(() => {})
      await second.end().catch(() => {})
    }

    const codes = [
      (firstError as { code?: string } | null)?.code,
      (secondError as { code?: string } | null)?.code,
    ]
    assert.ok(
      codes.includes('40P01'),
      `PostgreSQL must abort one of the two with 40P01; got ${JSON.stringify(codes)}`,
    )
  },
)

// ---------------------------------------------------------------------------
// THE ORDER, PATH BY PATH
// ---------------------------------------------------------------------------

test(
  'BOOK-IN takes stock_transfers before wms_asn_line_maps (Codex r9 MEDIUM-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // The path that was the violator. This is the assertion that goes red on the
    // pre-fix code: the book-in used to hold the ASN rows from its very first lock
    // and reach `stock_transfers` only hundreds of lines later.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('bookin')
    const observed = await acquiresTransferBeforeAsnLine({
      databaseUrl,
      transferId: seeded.transfer.id,
      asnLineMapId: seeded.asnLineMapId,
      run: () => runBookedIn(seeded),
    })
    assert.equal(
      observed.transferFirst,
      true,
      'the book-in held wms_asn_line_maps while waiting for stock_transfers — that is the cycle',
    )
  },
)

test(
  'RECEIVE takes stock_transfers before wms_asn_line_maps (Codex r9 MEDIUM-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('receive')
    const { receiveTransfer } = await import('@/app/actions/transfers')
    const observed = await acquiresTransferBeforeAsnLine({
      databaseUrl,
      transferId: seeded.transfer.id,
      asnLineMapId: seeded.asnLineMapId,
      run: () => receiveTransfer(seeded.transfer.id),
    })
    assert.equal(observed.transferFirst, true)
  },
)

test(
  'CANCELLATION takes stock_transfers before wms_asn_line_maps (Codex r9 MEDIUM-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('cancel')
    const { cancelDispatchedTransfer } = await import('@/app/actions/transfers')
    const observed = await acquiresTransferBeforeAsnLine({
      databaseUrl,
      transferId: seeded.transfer.id,
      asnLineMapId: seeded.asnLineMapId,
      run: () => cancelDispatchedTransfer(seeded.transfer.id),
    })
    assert.equal(observed.transferFirst, true)
  },
)

test(
  'ALIGNMENT takes stock_transfers before wms_asn_line_maps (Codex r9 HIGH-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // Alignment took NO locks at all before this round, so this assertion is also
    // what says the round-9 locks are really being acquired — a version that only
    // re-read without locking would report `transferFirst: true` for the wrong
    // reason, which is why the alignment race below is asserted on posted amounts
    // rather than on this.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('align')
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')
    const observed = await acquiresTransferBeforeAsnLine({
      databaseUrl,
      transferId: seeded.transfer.id,
      asnLineMapId: seeded.asnLineMapId,
      run: () => applyMintsoftAlignmentForProduct({
        binding: seeded.binding as never,
        jobId: `r9-align-${Date.now()}`,
        productId: seeded.product.id,
        sku: seeded.tag,
        delta: LINE_QTY,
        imsQty: 0, // the fixture materialises the stock level at zero (Codex r12 HIGH-1)
        dryRun: false,
      }),
    })
    assert.equal(observed.transferFirst, true)
  },
)

/**
 * THE SECOND PAIR: `wms_asn_line_maps` before `stock_levels`.
 *
 * WHY IT NEEDS ITS OWN TRIPWIRE. The one above holds the transfer row, so a path
 * that locks the transfer first blocks at its very first statement and never reaches
 * either of these two — which makes the transfer/ASN tripwire pass whether the ASN
 * lock is hoisted or not. (Proved: deleting the hoist from `receiveTransfer` left
 * all four of those tests green.) The pair the hoist actually orders is this one.
 *
 * It matters because `receiveTransfer` locks `stock_levels` and only then writes the
 * ASN rows, while booked-in reconciliation reaches `stock_levels` inside its receipt
 * loop, long after the ASN rows. Ordering only the transfer/ASN pair would have left
 * {stock_levels, wms_asn_line_maps} crossed in exactly the same way, one table over —
 * a fixed cycle replaced by an unfixed one.
 *
 * Same technique, one table down: hold the stock level, and ask whether the ASN row
 * is still free. Here the CONFORMING answer is 55P03 — the path should already be
 * holding the ASN row when it blocks on the stock level.
 */
async function acquiresAsnLineBeforeStockLevel(params: {
  databaseUrl: string
  productId: string
  warehouseId: string
  asnLineMapId: string
  run: () => Promise<unknown>
}): Promise<boolean> {
  const blocker = await rawSession(params.databaseUrl)
  const probe = await rawSession(params.databaseUrl)
  try {
    const blockerPid = await backendPid(blocker)
    await blocker.query('BEGIN')
    await blocker.query(
      'SELECT id FROM stock_levels WHERE "productId" = $1 AND "warehouseId" = $2 FOR UPDATE',
      [params.productId, params.warehouseId],
    )

    const running = params.run().then(() => {}, () => {})
    await waitForBlockedBackend(probe, {
      blockedBy: [blockerPid],
      waitingOn: /stock_levels/i,
      describe: 'ASN-before-stock tripwire',
    })

    let asnLineFirst: boolean
    await probe.query('BEGIN')
    try {
      await probe.query(
        'SELECT id FROM wms_asn_line_maps WHERE id = $1 FOR UPDATE NOWAIT',
        [params.asnLineMapId],
      )
      asnLineFirst = false
    } catch (error) {
      if ((error as { code?: string }).code !== '55P03') throw error
      asnLineFirst = true
    }
    await probe.query('ROLLBACK')

    await blocker.query('ROLLBACK')
    await running
    return asnLineFirst
  } finally {
    await blocker.end().catch(() => {})
    await probe.end().catch(() => {})
  }
}

test(
  'RECEIVE takes wms_asn_line_maps before stock_levels (Codex r9 MEDIUM-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('recvsl', { destinationStockLevel: true })
    const { receiveTransfer } = await import('@/app/actions/transfers')
    assert.equal(
      await acquiresAsnLineBeforeStockLevel({
        databaseUrl,
        productId: seeded.product.id,
        warehouseId: seeded.destination.id,
        asnLineMapId: seeded.asnLineMapId,
        run: () => receiveTransfer(seeded.transfer.id),
      }),
      true,
      'receiveTransfer blocked on stock_levels without holding the ASN rows it goes on to write — '
      + 'that is stock_levels-then-ASN, and the webhook book-in is ASN-then-stock_levels',
    )
  },
)

test(
  'CANCELLATION takes wms_asn_line_maps before stock_levels (Codex r9 MEDIUM-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('cancelsl', { sourceStockLevel: true })
    const { cancelDispatchedTransfer } = await import('@/app/actions/transfers')
    assert.equal(
      await acquiresAsnLineBeforeStockLevel({
        databaseUrl,
        productId: seeded.product.id,
        warehouseId: seeded.source.id,
        asnLineMapId: seeded.asnLineMapId,
        run: () => cancelDispatchedTransfer(seeded.transfer.id),
      }),
      true,
    )
  },
)

test(
  'PARTIAL RECEIPT takes wms_asn_line_maps before stock_levels (Codex r9 MEDIUM-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // The fourth transfer path. It does not WRITE the ASN rows, but it sizes the
    // receipt from them, so an alignment crediting them between the read and the
    // write offers up quantity that has already landed and been layered.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('partsl', { destinationStockLevel: true })
    const { receiveTransferPartial } = await import('@/app/actions/transfers')
    assert.equal(
      await acquiresAsnLineBeforeStockLevel({
        databaseUrl,
        productId: seeded.product.id,
        warehouseId: seeded.destination.id,
        asnLineMapId: seeded.asnLineMapId,
        run: () => receiveTransferPartial(
          seeded.transfer.id,
          [{ lineId: seeded.transferLineId, qty: 4 }],
          `r9-partsl-${Date.now()}`,
        ),
      }),
      true,
    )
  },
)

test(
  'BOOK-IN takes wms_asn_line_maps before stock_levels (Codex r9 — the other side of the pair)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // The path the two above have to agree WITH. If this ever flipped, hoisting the
    // receipt paths' ASN locks would be the thing creating the cycle rather than
    // closing it, so it is asserted rather than assumed.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('bookinsl', { destinationStockLevel: true })
    assert.equal(
      await acquiresAsnLineBeforeStockLevel({
        databaseUrl,
        productId: seeded.product.id,
        warehouseId: seeded.destination.id,
        asnLineMapId: seeded.asnLineMapId,
        run: () => runBookedIn(seeded),
      }),
      true,
    )
  },
)

test(
  'ALIGNMENT takes wms_asn_line_maps before stock_levels (Codex r10 HIGH-2)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // THE HOLE ROUND 9 LEFT. Round 9 added this family precisely because the
    // transfer/ASN tripwire cannot see the ASN lock — a path that takes the transfer
    // first blocks at its first statement and never reaches either row, so deleting
    // the hoist left all four of those tests green. Round 9 then wrote the family
    // for receipt, cancellation, partial receipt and book-in and left ALIGNMENT out,
    // which put alignment back in exactly the blind spot the family exists to cover:
    // its `lockWmsAsnLineMaps` was asserted by nothing, and deleting it regressed
    // alignment to stock-before-ASN against a book-in that goes ASN-before-stock —
    // the same crossing, on the pair one table down (Codex round-10 HIGH-2).
    //
    // Same tripwire as the four above, and the conforming answer is the same 55P03:
    // when alignment blocks on the destination stock level it must ALREADY be
    // holding the ASN rows it planned from.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('alignsl', { destinationStockLevel: true })
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')
    assert.equal(
      await acquiresAsnLineBeforeStockLevel({
        databaseUrl,
        productId: seeded.product.id,
        warehouseId: seeded.destination.id,
        asnLineMapId: seeded.asnLineMapId,
        run: () => applyMintsoftAlignmentForProduct({
          binding: seeded.binding as never,
          jobId: `r10-alignsl-${Date.now()}`,
          productId: seeded.product.id,
          sku: seeded.tag,
          delta: LINE_QTY,
          imsQty: 0, // the fixture materialises the stock level at zero (Codex r12 HIGH-1)
          dryRun: false,
        }),
      }),
      true,
      'alignment blocked on stock_levels without holding the ASN rows its plan was built from — '
      + 'that is stock_levels-then-ASN, and the webhook book-in is ASN-then-stock_levels',
    )
  },
)

// ---------------------------------------------------------------------------
// THE WAIT ITSELF (Codex round-10 HIGH-3)
// ---------------------------------------------------------------------------

test(
  'the lock wait is tied to THIS blocker — the round-9 count was not (Codex r10 HIGH-3)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // Every tripwire in this file is only as good as the moment it probes at, and
    // round 9 chose that moment by counting lock-blocked backends in the database.
    // This test is the demonstration that the count is not about the path under
    // test: it stands up a lock-blocked pair on a DIFFERENT fixture — which is what
    // another file of `npm run test:concurrency` looks like, since the runner gives
    // every file its own process against ONE database — and shows the round-9
    // predicate satisfied by it while nothing whatsoever is running against this
    // test's own fixture. Then it shows the replacement refusing that same backend
    // and accepting only the one genuinely blocked by this test's blocker.
    const databaseUrl = loadEnv()
    const mine = await seedDispatchedTransferWithOpenAsn('waitmine')
    const other = await seedDispatchedTransferWithOpenAsn('waitother')

    const myBlocker = await rawSession(databaseUrl)
    const unrelatedHolder = await rawSession(databaseUrl)
    const unrelatedWaiter = await rawSession(databaseUrl)
    const probe = await rawSession(databaseUrl)
    try {
      const myBlockerPid = await backendPid(myBlocker)
      const unrelatedHolderPid = await backendPid(unrelatedHolder)
      const unrelatedWaiterPid = await backendPid(unrelatedWaiter)

      // This test's own blocker, holding this test's own transfer row. NOTHING is
      // running against it — no path has been started at all.
      await myBlocker.query('BEGIN')
      await myBlocker.query('SELECT id FROM stock_transfers WHERE id = $1 FOR UPDATE', [mine.transfer.id])

      // The round-9 baseline, taken exactly where round 9 took it.
      const baselinePids = await lockBlockedBackendPids(probe)

      // An unrelated pair on an unrelated fixture, blocked on each other.
      await unrelatedHolder.query('BEGIN')
      await unrelatedHolder.query('SELECT id FROM stock_transfers WHERE id = $1 FOR UPDATE', [other.transfer.id])
      await unrelatedWaiter.query('BEGIN')
      const unrelatedWaiting = unrelatedWaiter
        .query('SELECT id FROM stock_transfers WHERE id = $1 FOR UPDATE', [other.transfer.id])
        .then(() => {}, () => {})
      await waitForBlockedBackend(probe, {
        blockedBy: [unrelatedHolderPid],
        waitingOn: /stock_transfers/i,
        describe: 'the unrelated pair must really be blocked',
      })

      // (a) THE FALSE POSITIVE, SHOWN RATHER THAN ARGUED. The round-9 population has
      //     gained a backend since its baseline, so `count > sinceCount` is now true
      //     and its wait would return here — and the backend that made it true is
      //     the unrelated waiter, which cannot tell anyone anything about the path
      //     this test would have been probing.
      const arrivals = (await lockBlockedBackendPids(probe)).filter((pid) => !baselinePids.includes(pid))
      assert.ok(
        arrivals.includes(unrelatedWaiterPid),
        'expected the unrelated backend to enter the round-9 blocked population and satisfy its count',
      )

      // (b) THE REPLACEMENT IS NOT SATISFIED BY IT. Same database, same instant, same
      //     blocked backend — and the wait times out, because that backend is not
      //     blocked by THIS test's blocker.
      await assert.rejects(
        waitForBlockedBackend(probe, {
          blockedBy: [myBlockerPid],
          waitingOn: /stock_transfers/i,
          budgetMs: 750,
          describe: 'specificity check',
        }),
        /never reached that row lock/,
        'the new wait accepted an unrelated blocked backend — it is the round-9 predicate again',
      )

      // (c) AND IT IS SATISFIED BY THE REAL THING, while the unrelated pair is still
      //     blocked: a path that genuinely waits on the row this test's blocker holds
      //     is identified, by pid, and it is neither of the unrelated sessions.
      const { receiveTransfer } = await import('@/app/actions/transfers')
      const running = receiveTransfer(mine.transfer.id).then(() => {}, () => {})
      const observed = await waitForBlockedBackend(probe, {
        blockedBy: [myBlockerPid],
        waitingOn: /stock_transfers/i,
        describe: 'the real path',
      })
      assert.notEqual(observed.pid, unrelatedWaiterPid)
      assert.notEqual(observed.pid, unrelatedHolderPid)
      assert.notEqual(observed.pid, myBlockerPid)

      await myBlocker.query('ROLLBACK')
      await running
      await unrelatedHolder.query('ROLLBACK')
      await unrelatedWaiting
      await unrelatedWaiter.query('ROLLBACK')
    } finally {
      await myBlocker.end().catch(() => {})
      await unrelatedHolder.end().catch(() => {})
      await unrelatedWaiter.end().catch(() => {})
      await probe.end().catch(() => {})
    }
  },
)

// ---------------------------------------------------------------------------
// THE CONCURRENT CANCELLATION RACE (Codex round-9 HIGH-1, o3d-2y5u)
// ---------------------------------------------------------------------------

test(
  'ALIGNMENT creates nothing when a cancellation commits mid-flight (Codex r9 HIGH-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // THE ROUTE. Alignment reads the transfer as IN_TRANSIT, and a
    // `cancelDispatchedTransfer` then restores the full quantity and a second set of
    // replacement layers at the SOURCE and commits before alignment writes. Both
    // copies stay live and a later landed-cost revaluation posts the inventory
    // reclassification twice — the branch's own defect, one route over.
    //
    // FORCED, NOT HOPED FOR. The cancellation is run to COMPLETION first while
    // alignment is held at its very first lock, so the interleaving is a fact of the
    // sequence rather than of the scheduler. Round 7's attempt used `Promise.all`,
    // which forces no overlap at all, and its own lock-removal mutation survived one
    // run in five.
    //
    // The hold is on the transfer row, which is the row alignment must now take
    // FIRST. That is what makes this test also a proof that the lock is real: if
    // alignment took no transfer lock, it would sail past the blocker, read
    // IN_TRANSIT and write — which is exactly the pre-fix failure.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('race', { sourceStockLevel: true })
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')
    const { cancelDispatchedTransfer } = await import('@/app/actions/transfers')

    const blocker = await rawSession(databaseUrl)
    const probe = await rawSession(databaseUrl)
    let alignResult: { applied?: boolean; correctedQty?: number; reason?: string } | null = null
    let alignError: unknown = null
    let cancelResult: { success?: boolean; message?: string } | null = null
    let alignmentBlocked = false

    try {
      const blockerPid = await backendPid(blocker)

      // (1) Park the CANCELLATION mid-transaction, at the source stock level — after
      // it has taken the transfer row and the ASN rows, before it has committed.
      await blocker.query('BEGIN')
      await blocker.query(
        'SELECT id FROM stock_levels WHERE "productId" = $1 AND "warehouseId" = $2 FOR UPDATE',
        [seeded.product.id, seeded.source.id],
      )
      const cancelling = cancelDispatchedTransfer(seeded.transfer.id)
        .then((value) => { cancelResult = value })
      // Identified, not counted: the backend blocked by THIS blocker, on stock_levels.
      // Its pid is the next link in the chain — it is the cancellation, and it is
      // what alignment must be seen to block on below (Codex round-10 HIGH-3).
      const cancellingBackend = await waitForBlockedBackend(probe, {
        blockedBy: [blockerPid],
        waitingOn: /stock_levels/i,
        describe: 'parking the cancellation',
      })

      // (2) Start the alignment into that window. This is the moment the finding is
      // about: the transfer is still IN_TRANSIT on disk, and a cancellation that
      // will restore every unit is already in flight.
      const aligning = applyMintsoftAlignmentForProduct({
        binding: seeded.binding as never,
        jobId: `r9-race-${Date.now()}`,
        productId: seeded.product.id,
        sku: seeded.tag,
        delta: LINE_QTY,
        imsQty: 0, // the fixture materialises the stock level at zero (Codex r12 HIGH-1)
        dryRun: false,
      }).then(
        (value) => { alignResult = value },
        (error) => { alignError = error },
      )

      // (3) Wait for whichever is true of the code under test, with no fixed pause:
      //
      //   · WITH the transfer lock, alignment blocks on `stock_transfers` — and
      //     specifically on the row THE CANCELLATION holds, which is why the wait
      //     names the cancellation's pid rather than counting blocked backends.
      //   · WITHOUT it (the pre-fix code, and `development`), alignment never blocks
      //     at all: it reads IN_TRANSIT, books the destination stock and lays the
      //     second layer, and SETTLES here.
      //
      // Both outcomes are observable facts, so the release below happens at the right
      // moment in either case and the assertions can tell the two apart.
      alignmentBlocked = await Promise.race([
        waitForBlockedBackend(probe, {
          blockedBy: [cancellingBackend.pid],
          waitingOn: /stock_transfers/i,
          exclude: [cancellingBackend.pid],
          describe: 'alignment parked behind the cancellation',
        }).then(() => true),
        aligning.then(() => false),
      ])

      // (4) Let the cancellation COMMIT.
      await blocker.query('ROLLBACK')
      await cancelling
      await aligning
    } finally {
      await blocker.end().catch(() => {})
      await probe.end().catch(() => {})
    }

    assert.equal(cancelResult!.success, true, `the cancellation must commit: ${JSON.stringify(cancelResult)}`)
    assert.equal(
      alignmentBlocked,
      true,
      'alignment ran straight through a transfer another transaction was cancelling — it took no transfer lock',
    )

    assert.equal(alignError, null, `alignment must fail cleanly, not throw: ${String(alignError)}`)
    assert.equal(
      alignResult!.applied,
      false,
      `alignment must refuse a transfer cancelled under it: ${JSON.stringify(alignResult)}`,
    )
    assert.equal(alignResult!.correctedQty, 0)

    // THE POSTED AMOUNTS, which are what the finding is actually about.
    const { db } = seeded
    const destinationStock = await db.stockLevel.findUnique({
      where: { productId_warehouseId: { productId: seeded.product.id, warehouseId: seeded.destination.id } },
      select: { quantity: true },
    })
    assert.equal(
      Number(destinationStock?.quantity ?? 0),
      0,
      'no stock may exist at the DESTINATION for units the cancellation restored to source',
    )
    const destinationLayers = await db.costLayer.findMany({
      where: { productId: seeded.product.id, warehouseId: seeded.destination.id },
      select: { receivedQty: true },
    })
    assert.equal(
      destinationLayers.length,
      0,
      'and no second replacement cost layer — that layer is what makes a later revaluation post twice',
    )

    // The source holds the restored units exactly once.
    const sourceStock = await db.stockLevel.findUnique({
      where: { productId_warehouseId: { productId: seeded.product.id, warehouseId: seeded.source.id } },
      select: { quantity: true },
    })
    assert.equal(Number(sourceStock?.quantity ?? 0), LINE_QTY, 'the cancellation restored the line to source')

    const status = await db.stockTransfer.findUnique({
      where: { id: seeded.transfer.id },
      select: { status: true },
    })
    assert.equal(status?.status, 'CANCELLED')

    // And the transfer line's ASN row must not have been credited: a credit with no
    // stock behind it would strand the line as over-landed for ever.
    const asnLine = await db.wmsAsnLineMap.findUnique({
      where: { id: seeded.asnLineMapId },
      select: { qtyAccountedViaSnapshot: true },
    })
    assert.equal(Number(asnLine?.qtyAccountedViaSnapshot ?? 0), 0)
  },
)

test(
  'ALIGNMENT still applies when NO cancellation intervenes — the refusal is not blanket (Codex r9)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // The same shape with the cancellation removed. Without this, an alignment that
    // simply refused everything would satisfy the race test and the whole path would
    // be dead.
    const databaseUrl = loadEnv()
    const seeded = await seedDispatchedTransferWithOpenAsn('racefree')
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')

    const blocker = await rawSession(databaseUrl)
    const probe = await rawSession(databaseUrl)
    let alignResult: { applied?: boolean; correctedQty?: number } | null = null
    try {
      const blockerPid = await backendPid(blocker)
      await blocker.query('BEGIN')
      await blocker.query('SELECT id FROM stock_transfers WHERE id = $1 FOR UPDATE', [seeded.transfer.id])
      const aligning = applyMintsoftAlignmentForProduct({
        binding: seeded.binding as never,
        jobId: `r9-racefree-${Date.now()}`,
        productId: seeded.product.id,
        sku: seeded.tag,
        delta: LINE_QTY,
        imsQty: 0, // the fixture materialises the stock level at zero (Codex r12 HIGH-1)
        dryRun: false,
      }).then((value) => { alignResult = value })
      await waitForBlockedBackend(probe, {
        blockedBy: [blockerPid],
        waitingOn: /stock_transfers/i,
        describe: 'alignment parked on its own transfer lock',
      })
      await blocker.query('ROLLBACK')
      await aligning
    } finally {
      await blocker.end().catch(() => {})
      await probe.end().catch(() => {})
    }

    assert.equal(alignResult!.applied, true, `alignment must still apply: ${JSON.stringify(alignResult)}`)
    assert.equal(alignResult!.correctedQty, LINE_QTY)
    const { db } = seeded
    const destinationStock = await db.stockLevel.findUnique({
      where: { productId_warehouseId: { productId: seeded.product.id, warehouseId: seeded.destination.id } },
      select: { quantity: true },
    })
    assert.equal(Number(destinationStock?.quantity ?? 0), LINE_QTY)
  },
)

// ---------------------------------------------------------------------------
// THE RE-READ THAT WAS NOT RESTRICTED TO THE LOCKED ROWS
// (Codex round-10 HIGH-1 — which is round-8 HIGH-2, returned)
// ---------------------------------------------------------------------------

/**
 * A purchase-order world: ONE product in ONE warehouse, and as many PO-backed open
 * ASNs on it as a test wants.
 *
 * PURCHASE ORDERS, NOT TRANSFERS, because the PO side is where the gap was, and the
 * asymmetry is the point. A transfer-backed row that appears between alignment's two
 * reads is already refused — its parent transfer cannot be in the locked set, and
 * the round-9 check tests exactly that — and a transfer-backed row whose parent IS
 * locked cannot be moved underneath alignment, because every writer of those rows
 * takes the transfer first and would block. A PO-backed row has neither guard:
 * alignment locks no `purchase_orders` row, so there is no parent set for a raced PO
 * line to fail, and the book-in that credits it takes no lock alignment holds.
 */
async function seedPurchaseAsnWorld(label: string) {
  const { db } = await import('@/lib/db')

  const uid = `${Date.now().toString(36)}${Math.floor(Math.random() * 1_679_616).toString(36).padStart(4, '0')}`.toUpperCase()
  const tag = `R10PO-${label}-${process.pid}-${uid}`
  const product = await db.product.create({
    data: { sku: tag, name: `r10 raced PO line ${label}`, type: 'SIMPLE', countryOfOrigin: 'CN' },
    select: { id: true },
  })
  const warehouse = await db.warehouse.create({
    data: { code: `RX${uid}`, name: `${tag} wh`, type: 'STANDARD' },
    select: { id: true, code: true, name: true },
  })
  // Materialised, so a test can park a transaction on the row alignment must take
  // last — and so the stock it holds is a number the assertions can read.
  await db.stockLevel.create({
    data: { productId: product.id, warehouseId: warehouse.id, quantity: '0', reservedQty: '0' },
    select: { productId: true },
  })
  const supplier = await db.supplier.create({
    data: { name: `${tag} supplier`, currency: 'GBP' },
    select: { id: true },
  })

  /**
   * One PO with one line, and one OPEN ASN mapped to that line.
   *
   * `alreadyReceived` seeds the line as HAVING BEEN RECEIVED already — stock on the
   * shelf, a cost layer behind it, `qtyReceived` set — with the ASN row still
   * showing nothing processed. That is an ordinary state: goods booked in by hand,
   * with the WMS callback still to arrive.
   */
  async function addPurchaseOrderAsn(
    suffix: string,
    qty: number,
    options: { alreadyReceived?: boolean } = {},
  ) {
    const reference = `${tag}-${suffix}`
    const total = qty * UNIT_COST
    const po = await db.purchaseOrder.create({
      data: {
        reference,
        supplierId: supplier.id,
        status: options.alreadyReceived ? 'PARTIALLY_RECEIVED' : 'PO_SENT',
        currency: 'GBP',
        fxRateToBase: '1',
        subtotalForeign: total,
        subtotalBase: total,
        totalForeign: total,
        totalBase: total,
        destinationWarehouseId: warehouse.id,
        lines: {
          create: [{
            productId: product.id,
            qty: `${qty}.0000`,
            qtyReceived: options.alreadyReceived ? `${qty}.0000` : '0.0000',
            unitCostForeign: `${UNIT_COST}.000000`,
            unitCostBase: `${UNIT_COST}.000000`,
            // Explicit, because every receipt path reads `landedUnitCostBase ??
            // unitCostBase` and the column defaults to 0 rather than NULL. Left
            // unset, every layer this fixture produced would be a £0 layer and the
            // money assertion below would pass on nothing.
            landedUnitCostBase: `${UNIT_COST}.000000`,
            totalForeign: total,
            totalBase: total,
          }],
        },
      },
      select: { id: true, lines: { select: { id: true } } },
    })

    if (options.alreadyReceived) {
      await db.costLayer.create({
        data: {
          productId: product.id,
          warehouseId: warehouse.id,
          receivedQty: `${qty}.000000`,
          remainingQty: `${qty}.000000`,
          unitCostBase: UNIT_COST,
          poLineId: po.lines[0]!.id,
        },
        select: { id: true },
      })
      await db.stockLevel.update({
        where: { productId_warehouseId: { productId: product.id, warehouseId: warehouse.id } },
        data: { quantity: { increment: qty } },
        select: { productId: true },
      })
    }

    const asn = await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture row, not a core flow branch
        externalAsnId: reference,
        sourceType: 'PURCHASE_ORDER',
        sourceId: po.id,
        warehouseId: warehouse.id,
        status: 'OPEN',
        lines: {
          create: [{
            externalAsnLineId: `${reference}-1`,
            sourceType: 'PURCHASE_ORDER_LINE',
            sourceLineId: po.lines[0]!.id,
            productId: product.id,
            sku: tag,
            expectedQty: `${qty}.0000`,
          }],
        },
      },
      select: { id: true, lines: { select: { id: true, externalAsnLineId: true } } },
    })

    return {
      reference,
      qty,
      poId: po.id,
      poLineId: po.lines[0]!.id,
      asnId: asn.id,
      asnLineMapId: asn.lines[0]!.id,
      externalAsnLineId: asn.lines[0]!.externalAsnLineId,
    }
  }

  /** The real webhook book-in for one of those ASNs, for its whole quantity. */
  async function runBookedInFor(asn: Awaited<ReturnType<typeof addPurchaseOrderAsn>>) {
    const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
    const event = await db.wmsInboundReceiptEvent.create({
      data: {
        connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture row, not a core flow branch
        externalEventId: `${asn.reference}-evt-${Math.random().toString(36).slice(2, 8)}`,
        externalAsnId: asn.reference,
        payload: { asnId: asn.reference },
      },
      select: { id: true },
    })
    return processBookedInEvent(event.id, {
      // o3d-btiw: through the real normalizer over a live-shaped body.
      fetchRemoteAsn: async () => liveMintsoftBookedInAsnRef({
        externalAsnId: asn.reference,
        externalLineId: asn.externalAsnLineId,
        sourceLineId: asn.poLineId,
        sku: tag,
        expectedQty: asn.qty,
        bookedQty: asn.qty,
      }),
    })
  }

  const binding = {
    id: `binding-${tag}`,
    connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture value, not a core flow branch
    active: true,
    externalWarehouseId: '1',
    stockSyncMode: 'ALIGN_TO_WMS' as const,
    syncFrequencyMinutes: 60,
    discrepancyThresholds: null,
    reportRecipients: [],
    alignmentConfirmedAt: new Date(),
    alignDownReasonId: null,
    warehouseId: warehouse.id,
    lastStockSyncAt: null,
    connection: { active: true },
    warehouse,
  }

  return { db, tag, product, warehouse, binding, addPurchaseOrderAsn, runBookedInFor }
}

test(
  'ALIGNMENT refuses a PO ASN line created after its locks, and books no unit twice (Codex r10 HIGH-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // THE ROUTE, forced step by step rather than hoped for:
    //
    //  (1) Alignment discovers ASN-A alone and takes its `wms_asn_line_maps` lock on
    //      A alone — parked there by a session already holding that row.
    //  (2) ASN-B, a SECOND purchase order for the same product and warehouse, is
    //      created and committed. Its ten units are already on the shelf: received by
    //      hand, layered, with the WMS callback still outstanding. Alignment holds
    //      nothing that covers row B and never will — it locks no `purchase_orders`
    //      row, so there is no parent lock for a raced PO line to fail.
    //  (3) The real webhook book-in for ASN-B starts and is parked at ASN-B's HEADER
    //      row, before it has credited row B.
    //  (4) Alignment is released. It locks A, re-reads — and this is the moment the
    //      finding is about: at READ COMMITTED the re-read returns row B, whose
    //      counters still say ten units unaccounted, because the book-in has not
    //      committed. Alignment plans 4 from A and 6 from B and reaches for the stock
    //      level, which is held.
    //  (5) The book-in is released and commits, crediting row B for all ten. Every
    //      counter alignment planned from is now stale.
    //  (6) The stock level is released and alignment writes.
    //
    // BEFORE THE FIX alignment books ten units — six of them against a row a
    // committed book-in has just accounted in full — so twenty units of stock and
    // £100 of layers stand for the fourteen that were ordered and the ten that
    // arrived.
    //
    // AFTER THE FIX row B is not in the locked set, so the re-read refuses it and the
    // ten units on the shelf stay ten.
    //
    // WHICH BRANCH THIS ARM EXERCISES (6oyu.19, Codex round-11 HIGH-1). ASN-A holds
    // FOUR units against a TEN-unit delta, so once row B is refused the plan cannot
    // complete. Until round 11 that was the ONLY branch that consulted `refused`,
    // which meant this arm could not reach — and therefore could not prove anything
    // about — the case where the surviving candidate covers the delta on its own.
    // Round 11 made a raced row terminal BEFORE the planner runs, so this arm now
    // exits through `racedRefusals`; the incomplete-plan branch it used to exit
    // through is exercised by `transfer-snapshot-shortfall.concurrent.test.ts`. The
    // full-capacity case — the one this arm was structurally unable to reach — is
    // the test immediately below.
    const databaseUrl = loadEnv()
    const world = await seedPurchaseAsnWorld('raced')
    const first = await world.addPurchaseOrderAsn('a', 4)
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')

    const holdAsnA = await rawSession(databaseUrl)
    const holdAsnBHeader = await rawSession(databaseUrl)
    const holdStock = await rawSession(databaseUrl)
    const probe = await rawSession(databaseUrl)
    let alignResult: { applied?: boolean; correctedQty?: number; reason?: string } | null = null
    let alignError: unknown = null
    let bookedInOutcome: unknown = null
    let bookedInError: unknown = null
    let alignmentReachedStock = false
    let second: Awaited<ReturnType<typeof world.addPurchaseOrderAsn>> | null = null

    try {
      const holdAsnAPid = await backendPid(holdAsnA)
      const holdAsnBHeaderPid = await backendPid(holdAsnBHeader)
      const holdStockPid = await backendPid(holdStock)

      // (1)
      await holdAsnA.query('BEGIN')
      await holdAsnA.query('SELECT id FROM wms_asn_line_maps WHERE id = $1 FOR UPDATE', [first.asnLineMapId])

      const aligning = applyMintsoftAlignmentForProduct({
        binding: world.binding as never,
        jobId: `r10-raced-${Date.now()}`,
        productId: world.product.id,
        sku: world.tag,
        delta: 10,
        imsQty: 0, // the fixture materialises the stock level at zero (Codex r12 HIGH-1)
        dryRun: false,
      }).then(
        (value) => { alignResult = value },
        (error) => { alignError = error },
      )
      await waitForBlockedBackend(probe, {
        blockedBy: [holdAsnAPid],
        waitingOn: /wms_asn_line_maps/i,
        describe: 'alignment parked at its ASN row lock, discovery done',
      })

      // (2) — AFTER the lock set was chosen, which is the whole point.
      second = await world.addPurchaseOrderAsn('b', 10, { alreadyReceived: true })

      // (3)
      await holdAsnBHeader.query('BEGIN')
      await holdAsnBHeader.query('SELECT id FROM wms_asn_maps WHERE id = $1 FOR UPDATE', [second.asnId])
      const bookingIn = world.runBookedInFor(second).then(
        (value) => { bookedInOutcome = value },
        (error) => { bookedInError = error },
      )
      await waitForBlockedBackend(probe, {
        blockedBy: [holdAsnBHeaderPid],
        waitingOn: /wms_asn_maps/i,
        describe: 'parking the book-in of the raced ASN at its header',
      })

      // The last lock alignment takes, held so that alignment stops between its
      // re-read and its writes rather than racing through them.
      await holdStock.query('BEGIN')
      await holdStock.query(
        'SELECT id FROM stock_levels WHERE "productId" = $1 AND "warehouseId" = $2 FOR UPDATE',
        [world.product.id, world.warehouse.id],
      )

      // (4) Release A. Alignment re-reads under its locks and then either refuses row
      //     B — settling without ever reaching for stock — or parks on the stock row
      //     with row B in its plan. Both are observable facts, so the releases below
      //     are correctly timed either way and the assertions tell the two apart.
      await holdAsnA.query('ROLLBACK')
      alignmentReachedStock = await Promise.race([
        waitForBlockedBackend(probe, {
          blockedBy: [holdStockPid],
          waitingOn: /stock_levels/i,
          describe: 'alignment parked at the stock level with its plan already made',
        }).then(() => true),
        aligning.then(() => false),
      ])

      // (5) The book-in commits while alignment cannot write. This is what makes
      //     alignment's plan stale rather than merely concurrent.
      await holdAsnBHeader.query('ROLLBACK')
      await bookingIn

      // (6)
      await holdStock.query('ROLLBACK')
      await aligning
    } finally {
      await holdAsnA.end().catch(() => {})
      await holdAsnBHeader.end().catch(() => {})
      await holdStock.end().catch(() => {})
      await probe.end().catch(() => {})
    }

    assert.equal(alignError, null, `alignment must refuse cleanly, not throw: ${String(alignError)}`)
    assert.equal(bookedInError, null, `the book-in must succeed: ${String(bookedInError)}`)
    assert.equal(
      (bookedInOutcome as { status?: string } | null)?.status,
      'processed',
      `the book-in must process the raced ASN: ${JSON.stringify(bookedInOutcome)}`,
    )

    const { db } = world
    // THE PRECONDITION, asserted rather than assumed: the book-in really did move the
    // counters alignment had already read. Without this the test could pass because
    // nothing raced at all.
    const racedRow = await db.wmsAsnLineMap.findUnique({
      where: { id: second!.asnLineMapId },
      select: { qtyAccountedViaSnapshot: true, lastProcessedReceivedQty: true, qtyAccountedViaReceipt: true },
    })
    assert.equal(
      Number(racedRow?.lastProcessedReceivedQty ?? 0),
      10,
      'the book-in did not credit the raced row, so nothing made alignment’s read stale',
    )

    // THE POSTED AMOUNTS, which is what "no unit twice" means.
    const stock = await db.stockLevel.findUnique({
      where: { productId_warehouseId: { productId: world.product.id, warehouseId: world.warehouse.id } },
      select: { quantity: true },
    })
    assert.equal(
      Number(stock?.quantity ?? 0),
      10,
      'stock was booked for units that had already landed — alignment planned against an ASN row it '
      + `never locked and a book-in credited it in between (alignment reached the stock lock: ${alignmentReachedStock})`,
    )

    const layers = await db.costLayer.findMany({
      where: { productId: world.product.id, warehouseId: world.warehouse.id },
      select: { receivedQty: true, unitCostBase: true },
    })
    assert.equal(
      layers.reduce((sum, layer) => sum + Number(layer.receivedQty), 0),
      10,
      'and the cost layers must cover those ten units once',
    )
    assert.equal(
      layers.reduce((sum, layer) => sum + Number(layer.receivedQty) * Number(layer.unitCostBase), 0),
      10 * UNIT_COST,
      'the money: £50 of inventory for the ten units at £5 that arrived, not £100 for twenty',
    )

    assert.equal(
      Number(racedRow?.qtyAccountedViaSnapshot ?? 0),
      0,
      'alignment credited an ASN row it never locked',
    )

    // And the row it DID lock is untouched, because a plan that cannot cover the
    // delta is not applied in part.
    const lockedRow = await db.wmsAsnLineMap.findUnique({
      where: { id: first.asnLineMapId },
      select: { qtyAccountedViaSnapshot: true },
    })
    assert.equal(Number(lockedRow?.qtyAccountedViaSnapshot ?? 0), 0)

    assert.equal(alignResult!.applied, false, `alignment must not apply: ${JSON.stringify(alignResult)}`)
    assert.equal(alignResult!.correctedQty, 0)
    // NOT VACUOUS: alignment must refuse for THIS reason, naming the raced ASN, and
    // not because the fixture failed to give it anything to do.
    assert.match(alignResult!.reason ?? '', new RegExp(second!.reference))
    assert.match(alignResult!.reason ?? '', /created after this run took its row locks/)
  },
)

// ---------------------------------------------------------------------------
// A RACED ROW IS TERMINAL EVEN WHEN THE LOCKED CANDIDATE COVERS THE WHOLE DELTA
// (Codex round-11 HIGH-1)
// ---------------------------------------------------------------------------

test(
  'ALIGNMENT refuses a raced ASN line when the locked candidate covers the FULL delta (Codex r11 HIGH-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // THE BRANCH THIS ARM EXERCISES, stated because the last three proofs on this
    // branch were built so they could not reach the case they claimed to cover.
    //
    // The arm above holds FOUR units against a TEN-unit delta: once the raced row is
    // refused the plan is incomplete, so it exits through the incomplete-plan branch
    // and the `refused` list is consulted only to EXPLAIN that. THIS arm holds TEN
    // against TEN. The surviving candidate covers the delta on its own, the planner
    // returns a complete plan, and every consultation of `refused` that existed
    // before round 11 is therefore skipped. Before the fix that is the silent drop:
    // the raced row is noted and thrown away, and the stale delta is applied in full.
    //
    // It is the SAME choreography as the arm above, deliberately — only the capacity
    // of ASN-A differs, so the one thing this test varies is the thing the finding is
    // about.
    //
    //  (1) Alignment discovers ASN-A (ten units of capacity) and parks on its
    //      `wms_asn_line_maps` row lock, its lock set already chosen.
    //  (2) ASN-B is created and committed for the SAME product and warehouse, its
    //      ten units already on the shelf and layered — a manual receipt with the WMS
    //      callback still outstanding. Stock is now ten. Alignment's `delta` of ten
    //      was measured when stock was zero, so it is now entirely stale.
    //  (3) The real webhook book-in for ASN-B starts, parked at ASN-B's header.
    //  (4) Alignment is released. It locks A, re-reads, and sees row B unlocked.
    //  (5) The book-in commits.
    //  (6) The stock level is released.
    //
    // BEFORE THE FIX: ASN-A's ten units of capacity absorb the whole stale delta, the
    // plan completes, `refused` is never read, and alignment adds ten more units to
    // the ten already on the shelf — twenty units and £100 of layers for ten
    // received. AFTER: the raced row ends the plan before the planner runs.
    const databaseUrl = loadEnv()
    const world = await seedPurchaseAsnWorld('fullcap')
    // TEN, not four. This single number is what makes the bypass reachable.
    const first = await world.addPurchaseOrderAsn('a', 10)
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')

    const holdAsnA = await rawSession(databaseUrl)
    const holdAsnBHeader = await rawSession(databaseUrl)
    const holdStock = await rawSession(databaseUrl)
    const probe = await rawSession(databaseUrl)
    let alignResult: { applied?: boolean; correctedQty?: number; reason?: string } | null = null
    let alignError: unknown = null
    let bookedInOutcome: unknown = null
    let bookedInError: unknown = null
    let alignmentReachedStock = false
    let second: Awaited<ReturnType<typeof world.addPurchaseOrderAsn>> | null = null

    try {
      const holdAsnAPid = await backendPid(holdAsnA)
      const holdAsnBHeaderPid = await backendPid(holdAsnBHeader)
      const holdStockPid = await backendPid(holdStock)

      // (1)
      await holdAsnA.query('BEGIN')
      await holdAsnA.query('SELECT id FROM wms_asn_line_maps WHERE id = $1 FOR UPDATE', [first.asnLineMapId])

      const aligning = applyMintsoftAlignmentForProduct({
        binding: world.binding as never,
        jobId: `r11-fullcap-${Date.now()}`,
        productId: world.product.id,
        sku: world.tag,
        delta: 10,
        imsQty: 0, // the fixture materialises the stock level at zero (Codex r12 HIGH-1)
        dryRun: false,
      }).then(
        (value) => { alignResult = value },
        (error) => { alignError = error },
      )
      await waitForBlockedBackend(probe, {
        blockedBy: [holdAsnAPid],
        waitingOn: /wms_asn_line_maps/i,
        describe: 'alignment parked at its ASN row lock, discovery done',
      })

      // (2)
      second = await world.addPurchaseOrderAsn('b', 10, { alreadyReceived: true })

      // (3)
      await holdAsnBHeader.query('BEGIN')
      await holdAsnBHeader.query('SELECT id FROM wms_asn_maps WHERE id = $1 FOR UPDATE', [second.asnId])
      const bookingIn = world.runBookedInFor(second).then(
        (value) => { bookedInOutcome = value },
        (error) => { bookedInError = error },
      )
      await waitForBlockedBackend(probe, {
        blockedBy: [holdAsnBHeaderPid],
        waitingOn: /wms_asn_maps/i,
        describe: 'parking the book-in of the raced ASN at its header',
      })

      await holdStock.query('BEGIN')
      await holdStock.query(
        'SELECT id FROM stock_levels WHERE "productId" = $1 AND "warehouseId" = $2 FOR UPDATE',
        [world.product.id, world.warehouse.id],
      )

      // (4)
      await holdAsnA.query('ROLLBACK')
      alignmentReachedStock = await Promise.race([
        waitForBlockedBackend(probe, {
          blockedBy: [holdStockPid],
          waitingOn: /stock_levels/i,
          describe: 'alignment parked at the stock level with the stale delta already planned',
        }).then(() => true),
        aligning.then(() => false),
      ])

      // (5)
      await holdAsnBHeader.query('ROLLBACK')
      await bookingIn

      // (6)
      await holdStock.query('ROLLBACK')
      await aligning
    } finally {
      await holdAsnA.end().catch(() => {})
      await holdAsnBHeader.end().catch(() => {})
      await holdStock.end().catch(() => {})
      await probe.end().catch(() => {})
    }

    assert.equal(alignError, null, `alignment must refuse cleanly, not throw: ${String(alignError)}`)
    assert.equal(bookedInError, null, `the book-in must succeed: ${String(bookedInError)}`)

    const { db } = world

    // THE PRECONDITION THAT MAKES THE BYPASS REACHABLE, asserted rather than assumed:
    // the candidate alignment KEPT really did have room for the entire delta. Without
    // this the test could pass through the incomplete-plan branch — the branch the
    // arm above already covers — and prove nothing new.
    const keptRow = await db.wmsAsnLineMap.findUnique({
      where: { id: first.asnLineMapId },
      select: { expectedQty: true, qtyAccountedViaSnapshot: true, lastProcessedReceivedQty: true },
    })
    assert.equal(
      Number(keptRow?.expectedQty ?? 0) - Number(keptRow?.lastProcessedReceivedQty ?? 0),
      10,
      'the surviving candidate must have capacity for the WHOLE 10-unit delta, or this arm is the '
      + 'incomplete-plan branch again and the bypass is unreachable from it',
    )

    // AND THE SECOND PRECONDITION: the world really did move.
    const racedRow = await db.wmsAsnLineMap.findUnique({
      where: { id: second!.asnLineMapId },
      select: { qtyAccountedViaSnapshot: true, lastProcessedReceivedQty: true },
    })
    assert.equal(
      Number(racedRow?.lastProcessedReceivedQty ?? 0),
      10,
      'the book-in did not credit the raced row, so nothing made alignment’s delta stale',
    )

    // THE MONEY. Ten units arrived; ten units and £50 must stand for them.
    const stock = await db.stockLevel.findUnique({
      where: { productId_warehouseId: { productId: world.product.id, warehouseId: world.warehouse.id } },
      select: { quantity: true },
    })
    assert.equal(
      Number(stock?.quantity ?? 0),
      10,
      'alignment applied a delta measured before a receipt it could not see, on a candidate that happened '
      + `to have room for all of it (alignment reached the stock lock: ${alignmentReachedStock})`,
    )

    const layers = await db.costLayer.findMany({
      where: { productId: world.product.id, warehouseId: world.warehouse.id },
      select: { receivedQty: true, unitCostBase: true },
    })
    assert.equal(
      layers.reduce((sum, layer) => sum + Number(layer.receivedQty), 0),
      10,
      'and the cost layers must cover those ten units once, not twice',
    )
    assert.equal(
      layers.reduce((sum, layer) => sum + Number(layer.receivedQty) * Number(layer.unitCostBase), 0),
      10 * UNIT_COST,
      'the money: £50 for the ten units at £5 that arrived, not £100 for twenty',
    )

    assert.equal(
      Number(keptRow?.qtyAccountedViaSnapshot ?? 0),
      0,
      'alignment credited the candidate it kept, which means it applied the stale delta',
    )

    assert.equal(alignResult!.applied, false, `alignment must not apply: ${JSON.stringify(alignResult)}`)
    assert.equal(alignResult!.correctedQty, 0)
    // NOT VACUOUS: it must refuse for the RACED reason specifically — the terminal
    // branch added in round 11 — and not because the fixture starved it of capacity.
    assert.match(alignResult!.reason ?? '', /measured before an ASN line committed under this run/)
    assert.match(alignResult!.reason ?? '', new RegExp(second!.reference))
    assert.match(alignResult!.reason ?? '', /created after this run took its row locks/)
    assert.doesNotMatch(
      alignResult!.reason ?? '',
      /only explain/,
      'this arm must NOT exit through the incomplete-plan branch — that is the arm above',
    )
  },
)

// ---------------------------------------------------------------------------
// THE ASN HEADER IS HELD, SO `closedAt` CANNOT MOVE UNDER THE PLAN
// (Codex round-11 MEDIUM-1)
// ---------------------------------------------------------------------------

test(
  'ALIGNMENT holds the parent and the header, so a real book-in cannot close the header under it (Codex r11 MEDIUM-1; row watched moved to purchase_orders in o3d-6nd55 r2)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // WHAT ROUND 10 ASSERTED AND WHY IT WAS WRONG. The candidate query selects on
    // `asn.closedAt IS NULL`. Round 10 left `wms_asn_maps` out of the lock set on the
    // written grounds that "nothing in this codebase ever sets closedAt". Three paths
    // do: lib/connectors/mintsoft/sync/booked-in-service.ts:1208 closes the header once every line
    // is fully processed, and the two ASN finalizers (app/actions/mintsoft-sync.ts
    // :3294 and :4222) stamp it closed when Mintsoft returns an already-BOOKED_IN
    // ASN. So the predicate was mutable for the whole of alignment's transaction.
    //
    // THE ROUTE TAKEN: the header is locked at step 3 of the global order, between
    // the step-2 parents and the step-4 line rows — not "serialised through the line
    // locks". A line-lock argument would have had to say that EVERY closedAt writer
    // also touches a line row of that ASN, which is another premise of the shape that
    // just expired twice. The lock is the fact.
    //
    // THE EVIDENCE, and it is a fact about locks rather than about source text: the
    // REAL webhook book-in — the code at booked-in-service.ts:1208 that does the
    // closing — is observed BLOCKED, with alignment named as the blocking backend,
    // while alignment's plan is already made. And while it is blocked, a third session
    // reads the header and sees `closedAt` still NULL.
    //
    // WHICH ROW IT BLOCKS ON CHANGED IN o3d-6nd55 r2, AND IT MOVED EARLIER, NOT LATER.
    // This arm used to watch for `wms_asn_maps`, alignment's step-3 lock. Align-up now
    // also locks its PO-backed parents and their cost rows at step 2b-2d, because the
    // cost it turns into a cost layer and a STOCK_RECEIPT journal is read from those
    // rows and used to be read unlocked (Codex round-2 HIGH-2). A PO-backed book-in
    // takes `purchase_orders` at step 2 BEFORE it reaches the header at step 3, so it
    // is now stopped one step sooner, by a lock taken in the documented order — which
    // is strictly stronger serialisation, not weaker, and cannot cycle because both
    // paths take step 2 before step 3.
    //
    // SO THE TRIPWIRE WATCHES `purchase_orders`, AND IT IS NOW A TRIPWIRE FOR BOTH
    // LOCKS. If alignment stopped holding the parent order the wait would exhaust its
    // budget here (the book-in would sail past step 2 and block on the header
    // instead), and if alignment stopped holding the header as well the book-in would
    // close it immediately and `closedAtWhileBlocked` below would be non-null. The
    // consequence assertion is unchanged and is still the one that matters.
    //
    // THE HEADER LOCK IS NOT REDUNDANT, even though this arm no longer observes it: a
    // TRANSFER-backed alignment holds no `purchase_orders` row at all, so for that
    // route step 3 is still the first row a closer meets. Removing it because a
    // PO-backed arm stopped seeing it would be the adjacent-property trap.
    //
    // WHICH BRANCH THIS ARM EXERCISES: the APPLIED branch. Alignment plans, reaches
    // its stock-level lock and writes — no refusal of any kind is involved. That is
    // deliberate: the header lock has to hold for a run that goes all the way to the
    // write, which is the run whose predicate matters.
    const databaseUrl = loadEnv()
    const world = await seedPurchaseAsnWorld('hdrlock')
    const only = await world.addPurchaseOrderAsn('a', 10)
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')

    const holdStock = await rawSession(databaseUrl)
    const probe = await rawSession(databaseUrl)
    let alignResult: { applied?: boolean; correctedQty?: number; reason?: string } | null = null
    let alignError: unknown = null
    let bookedInError: unknown = null
    let closedAtWhileBlocked: unknown = 'never read'

    try {
      const holdStockPid = await backendPid(holdStock)

      // Hold the LAST lock alignment takes, so it stops with its header and line
      // locks held and its plan made.
      await holdStock.query('BEGIN')
      await holdStock.query(
        'SELECT id FROM stock_levels WHERE "productId" = $1 AND "warehouseId" = $2 FOR UPDATE',
        [world.product.id, world.warehouse.id],
      )

      const aligning = applyMintsoftAlignmentForProduct({
        binding: world.binding as never,
        jobId: `r11-hdrlock-${Date.now()}`,
        productId: world.product.id,
        sku: world.tag,
        delta: 10,
        imsQty: 0, // the fixture materialises the stock level at zero (Codex r12 HIGH-1)
        dryRun: false,
      }).then(
        (value) => { alignResult = value },
        (error) => { alignError = error },
      )

      // This returns ALIGNMENT'S OWN backend pid, which is the identity the next link
      // of the chain is tied to. No count, no sleep.
      const alignmentBackend = await waitForBlockedBackend(probe, {
        blockedBy: [holdStockPid],
        waitingOn: /stock_levels/i,
        describe: 'alignment parked at the stock level, holding its ASN header and line locks',
      })

      // The real closer. It locks its purchase order at step 2 and then reaches for
      // the ASN header at step 3 — the row alignment now holds.
      const bookingIn = world.runBookedInFor(only).then(
        () => {},
        (error) => { bookedInError = error },
      )

      // THE PROOF. Without alignment's step-2b parent lock this wait exhausts its
      // budget and fails; without the step-3 header lock as well the book-in closes
      // the header immediately and is never blocked at all, which the `closedAt` read
      // below catches. See the note above for why the row watched here moved.
      await waitForBlockedBackend(probe, {
        blockedBy: [alignmentBackend.pid],
        waitingOn: /purchase_orders/i,
        describe: 'the book-in blocked on the purchase order that alignment holds at step 2b',
      })

      // AND THE CONSEQUENCE, not just the lock: while the closer is queued, the
      // predicate alignment planned on still reads the way alignment read it.
      const { rows } = await probe.query('SELECT "closedAt" FROM wms_asn_maps WHERE id = $1', [only.asnId])
      closedAtWhileBlocked = rows[0]?.closedAt ?? null

      await holdStock.query('ROLLBACK')
      await aligning
      await bookingIn
    } finally {
      await holdStock.end().catch(() => {})
      await probe.end().catch(() => {})
    }

    assert.equal(alignError, null, `alignment must complete, not throw: ${String(alignError)}`)
    assert.equal(bookedInError, null, `the book-in must succeed once released: ${String(bookedInError)}`)
    assert.equal(
      closedAtWhileBlocked,
      null,
      'the ASN header was closed while alignment was mid-transaction — the closedAt predicate the plan '
      + 'rests on moved under it, which is exactly what the step-2b and step-3 locks exist to stop',
    )
    // NOT VACUOUS: alignment must actually have gone through to its write, or the
    // header lock was never held across a plan that mattered.
    assert.equal(alignResult!.applied, true, `alignment must apply: ${JSON.stringify(alignResult)}`)
    assert.equal(alignResult!.correctedQty, 10)
  },
)

/**
 * ══════════════════════════════════════════════════════════════════════════════
 * THE STALE-BASIS ROUTE (6oyu.19, Codex round-12 HIGH-1)
 * ══════════════════════════════════════════════════════════════════════════════
 *
 * Every arm above is about a row alignment could not lock. This one is about the
 * case where it locked EVERYTHING and planned on a stale number anyway — the half of
 * round 11's own argument that round 11 did not reach.
 *
 * Round 11 made a raced row terminal and justified it like this: `delta` is
 * `wmsQty - imsQty` from a stock read taken before the transaction; a raced ASN row
 * means a receipt committed after that read; a receipt raises
 * `stock_levels.quantity` as it lands; therefore the delta is stale. The premise is
 * about THE STOCK MOVING. A new ASN row is only ONE way that announces itself. A
 * receipt booked against an ASN line that ALREADY EXISTED moves the stock, is
 * discovered, is locked, produces no `raced` entry at all — and the plan proceeds.
 *
 * THE FIXTURE MAKES THE TWO ASN LINES DO DIFFERENT JOBS so that no earlier refusal
 * can stand in for the guard. The receipt lands wholly on transfer B's ASN, using up
 * B's capacity, while transfer A's ASN keeps its full ten. The stale ten-unit delta
 * is therefore fully allocatable against A and passes straight through every branch
 * that could otherwise catch it: candidates exist, no parent is CANCELLED, capacity
 * covers the delta in full, and `refused` holds no `raced` entry. A partial receipt
 * against a SINGLE ASN row would have been caught by the capacity cap by coincidence
 * and proved nothing about this guard.
 *
 * WHICH BRANCH THIS ARM EXERCISES: the `stockLevel.quantity !== params.imsQty`
 * comparison taken under `lockStockLevelForAlignment`, reached with a COMPLETE plan.
 * The assertions pin it to that branch and not the raced one by the refusal wording,
 * which the two do not share.
 *
 * TRANSFER-BACKED, NOT PURCHASE-BACKED. The original reason no longer holds and is
 * recorded here so nobody re-derives it: until o3d-gles the webhook book-in of a
 * PURCHASE-backed ASN that actually added stock was rejected outright by
 * `stock_movements_reporting_evidence_guard`, because it wrote its PURCHASE_RECEIPT
 * movement with `referenceType: 'WmsAsnMap'` while the guard only accepts
 * `'PurchaseOrder'`, so no purchase-backed fixture could stage a real receipt.
 * o3d-gles fixed the writer (the movement now names the purchase order that vouches
 * for the units) and a purchase-backed fixture CAN now stage one — see
 * tests/concurrency/wms-purchase-receipt-evidence.concurrent.test.ts. This arm stays
 * transfer-backed because that is the shape it was written around, not because the
 * purchase path is unusable; the transfer book-in writes TRANSFER_IN, which the
 * trigger does not cover.
 *
 * SEQUENTIAL ON PURPOSE: the receipt commits BEFORE alignment begins, so there is no
 * interleaving to force and nothing here depends on the scheduler. It still needs a
 * real PostgreSQL — the money is read back off `cost_layers` and `stock_movements`.
 */
async function seedStaleBasisWorld(label: string) {
  const { db } = await import('@/lib/db')

  const uid = `${Date.now().toString(36)}${Math.floor(Math.random() * 1_679_616).toString(36).padStart(4, '0')}`.toUpperCase()
  const tag = `R12SB-${label}-${process.pid}-${uid}`
  const product = await db.product.create({
    data: { sku: tag, name: `r12 stale basis ${label}`, type: 'SIMPLE', countryOfOrigin: 'CN' },
    select: { id: true },
  })
  const source = await db.warehouse.create({
    data: { code: `RB${uid}S`, name: `${tag} source`, type: 'STANDARD' },
    select: { id: true, code: true, name: true },
  })
  const destination = await db.warehouse.create({
    data: { code: `RB${uid}D`, name: `${tag} dest`, type: 'STANDARD' },
    select: { id: true, code: true, name: true },
  })
  await db.stockLevel.create({
    data: { productId: product.id, warehouseId: destination.id, quantity: '0', reservedQty: '0' },
    select: { productId: true },
  })

  /** One dispatched transfer of `LINE_QTY` units, with its own OPEN ASN at the destination. */
  async function addDispatchedTransferWithAsn(suffix: string) {
    const reference = `${tag}-${suffix}`
    const sourceLayer = await db.costLayer.create({
      data: {
        productId: product.id,
        warehouseId: source.id,
        receivedQty: `${LINE_QTY}.000000`,
        remainingQty: '0.000000',
        unitCostBase: UNIT_COST,
      },
      select: { id: true },
    })
    const transfer = await db.stockTransfer.create({
      data: {
        reference,
        fromWarehouseId: source.id,
        toWarehouseId: destination.id,
        status: 'IN_TRANSIT',
        dispatchedAt: new Date(),
        lines: {
          create: [{
            productId: product.id,
            sku: tag,
            productName: `r12 stale basis ${label}`,
            qty: `${LINE_QTY}.0000`,
            qtyReceived: '0.0000',
            costLayerSnapshot: [{
              costLayerId: sourceLayer.id,
              qty: `${LINE_QTY}.000000`,
              unitCostBase: `${UNIT_COST}.000000`,
            }],
          }],
        },
      },
      select: { id: true, lines: { select: { id: true } } },
    })
    const transferLineId = transfer.lines[0]!.id
    const asn = await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture row, not a core flow branch
        externalAsnId: reference,
        sourceType: 'STOCK_TRANSFER',
        sourceId: transfer.id,
        warehouseId: destination.id,
        status: 'OPEN',
        lines: {
          create: [{
            externalAsnLineId: `${reference}-1`,
            sourceType: 'STOCK_TRANSFER_LINE',
            sourceLineId: transferLineId,
            productId: product.id,
            sku: tag,
            expectedQty: `${LINE_QTY}.0000`,
          }],
        },
      },
      select: { id: true, lines: { select: { id: true, externalAsnLineId: true } } },
    })
    return {
      reference,
      transferId: transfer.id,
      transferLineId,
      sourceLayerId: sourceLayer.id,
      asnId: asn.id,
      asnLineMapId: asn.lines[0]!.id,
      externalAsnLineId: asn.lines[0]!.externalAsnLineId,
    }
  }

  /** The real webhook book-in for one of those ASNs, for its whole quantity. */
  async function bookIn(asn: Awaited<ReturnType<typeof addDispatchedTransferWithAsn>>) {
    const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
    const event = await db.wmsInboundReceiptEvent.create({
      data: {
        connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture row, not a core flow branch
        externalEventId: `${asn.reference}-evt-${Math.random().toString(36).slice(2, 8)}`,
        externalAsnId: asn.reference,
        payload: { asnId: asn.reference },
      },
      select: { id: true },
    })
    return processBookedInEvent(event.id, {
      // o3d-btiw: through the real normalizer over a live-shaped body.
      fetchRemoteAsn: async () => liveMintsoftBookedInAsnRef({
        externalAsnId: asn.reference,
        externalLineId: asn.externalAsnLineId,
        sourceLineId: asn.transferLineId,
        sku: tag,
        expectedQty: LINE_QTY,
        bookedQty: LINE_QTY,
      }),
    })
  }

  const binding = {
    id: `binding-${tag}`,
    connector: 'mintsoft', // wms-connector-boundary-ok: 6oyu.19: a test fixture value, not a core flow branch
    active: true,
    externalWarehouseId: '1',
    stockSyncMode: 'ALIGN_TO_WMS' as const,
    syncFrequencyMinutes: 60,
    discrepancyThresholds: null,
    reportRecipients: [],
    alignmentConfirmedAt: new Date(),
    alignDownReasonId: null,
    warehouseId: destination.id,
    lastStockSyncAt: null,
    connection: { active: true },
    warehouse: destination,
  }

  // BOTH ASNs exist before anything is measured, so neither can ever be `raced`:
  // discovery sees them and the locks cover them.
  const spare = await addDispatchedTransferWithAsn('spare')
  const arriving = await addDispatchedTransferWithAsn('arriving')

  return { db, tag, product, destination, binding, spare, arriving, bookIn }
}

/** Money on the shelf, read back off the rows rather than inferred. */
async function destinationHoldings(
  db: Awaited<ReturnType<typeof seedStaleBasisWorld>>['db'],
  productId: string,
  warehouseId: string,
) {
  const layers = await db.costLayer.findMany({
    where: { productId, warehouseId },
    select: { remainingQty: true, unitCostBase: true },
  })
  const movements = await db.stockMovement.findMany({
    where: { productId, toWarehouseId: warehouseId },
    select: { totalValueBase: true },
  })
  const level = await db.stockLevel.findUnique({
    where: { productId_warehouseId: { productId, warehouseId } },
    select: { quantity: true },
  })
  return {
    quantity: Number(level?.quantity ?? 0),
    layerCount: layers.length,
    layerValue: layers.reduce((sum, l) => sum + Number(l.remainingQty) * Number(l.unitCostBase), 0),
    movementValue: movements.reduce((sum, m) => sum + Number(m.totalValueBase ?? 0), 0),
  }
}

test(
  'a receipt on an ALREADY-LOCKED ASN line makes the delta stale with no raced row, and the units are not booked twice (Codex r12 HIGH-1)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    loadEnv()
    const world = await seedStaleBasisWorld('stale')
    const { db, product, destination } = world
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')

    // (1) WHAT THE SWEEP MEASURED: IMS holds nothing, Mintsoft reports ten.
    const measured = await destinationHoldings(db, product.id, destination.id)
    assert.equal(measured.quantity, 0, 'precondition: the basis for this run is zero on hand')
    const imsQty = measured.quantity
    const delta = LINE_QTY - imsQty

    // (2) THE RECEIPT — the ten units Mintsoft was reporting, arriving in IMS by the
    //     ordinary webhook route, against an ASN line that already existed and will
    //     therefore be discovered AND locked by the alignment below.
    const bookedIn = await world.bookIn(world.arriving)
    assert.equal(
      (bookedIn as { status?: string }).status,
      'processed',
      `the book-in must process: ${JSON.stringify(bookedIn)}`,
    )

    // THE PRECONDITION, asserted rather than assumed: the gap the delta described is
    // now closed, by units this alignment's own transaction can no longer attribute.
    const settled = await destinationHoldings(db, product.id, destination.id)
    assert.equal(settled.quantity, LINE_QTY, 'the book-in put the ten units on the shelf')
    assert.equal(
      settled.layerValue.toFixed(2),
      (LINE_QTY * UNIT_COST).toFixed(2),
      `and £${(LINE_QTY * UNIT_COST).toFixed(2)} of inventory behind them`,
    )
    // AND THE OTHER PRECONDITION: the spare ASN row still has its FULL capacity, so
    // the stale delta really is allocatable and no capacity cap can refuse it for us.
    const spareRow = await db.wmsAsnLineMap.findUniqueOrThrow({
      where: { id: world.spare.asnLineMapId },
      select: { expectedQty: true, qtyAccountedViaSnapshot: true, qtyAccountedViaReceipt: true },
    })
    assert.equal(Number(spareRow.expectedQty), LINE_QTY)
    assert.equal(Number(spareRow.qtyAccountedViaSnapshot), 0)
    assert.equal(Number(spareRow.qtyAccountedViaReceipt), 0)

    // (3) THE SWEEP APPLIES ITS DELTA, measured before the receipt landed.
    const aligned = await applyMintsoftAlignmentForProduct({
      binding: world.binding as never,
      jobId: `r12-stale-${Date.now()}`,
      productId: product.id,
      sku: world.tag,
      delta,
      imsQty,
      dryRun: false,
    })

    assert.equal(
      aligned.applied,
      false,
      `the delta was settled before this transaction began and must not be applied again: ${JSON.stringify(aligned)}`,
    )
    // THE BRANCH. The refusal must be the stock-basis comparison — nothing raced
    // here, every row was discovered and locked.
    assert.match(
      aligned.reason,
      /IMS stock moved during the sync run/,
      `must refuse on the stock basis, got: ${aligned.reason}`,
    )
    assert.doesNotMatch(
      aligned.reason,
      /committed under this run/,
      'the raced-row refusal must NOT be what caught this — that is the branch this arm exists '
      + `to show cannot see it: ${aligned.reason}`,
    )

    // THE ASSERTION IS THE AMOUNT, read back off the rows.
    const after = await destinationHoldings(db, product.id, destination.id)
    assert.equal(after.quantity, LINE_QTY, `ten units arrived; IMS must hold ten, not ${after.quantity}`)
    assert.equal(
      after.layerValue.toFixed(2),
      (LINE_QTY * UNIT_COST).toFixed(2),
      `£${(LINE_QTY * UNIT_COST).toFixed(2)} of inventory must stand behind them, not `
      + `£${after.layerValue.toFixed(2)} (${after.layerCount} layers)`,
    )
    assert.equal(after.layerCount, settled.layerCount, 'no second layer was laid for the same units')
    assert.equal(
      after.movementValue.toFixed(2),
      settled.movementValue.toFixed(2),
      'and no second inbound movement was posted',
    )
    assert.equal(
      Number((await db.wmsAsnLineMap.findUniqueOrThrow({
        where: { id: world.spare.asnLineMapId },
        select: { qtyAccountedViaSnapshot: true },
      })).qtyAccountedViaSnapshot),
      0,
      'and the spare ASN row was never credited',
    )
  },
)

test(
  'the stock-basis refusal DISCRIMINATES: a delta measured against the settled quantity still applies (Codex r12 — not vacuous)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    // Without this arm, `return { kind: 'unavailable' }` placed where the guard is
    // would satisfy every assertion in the test above.
    loadEnv()
    const world = await seedStaleBasisWorld('fresh')
    const { db, product, destination } = world
    const { applyMintsoftAlignmentForProduct } =
      await import('@/lib/connectors/mintsoft/sync/stock-sync')

    const bookedIn = await world.bookIn(world.arriving)
    assert.equal((bookedIn as { status?: string }).status, 'processed', JSON.stringify(bookedIn))

    // The SAME world and the SAME spare row as the test above. The only difference is
    // that this sweep measured its basis AFTER the receipt, so its delta is live.
    const settled = await destinationHoldings(db, product.id, destination.id)
    assert.equal(settled.quantity, LINE_QTY)

    const aligned = await applyMintsoftAlignmentForProduct({
      binding: world.binding as never,
      jobId: `r12-fresh-${Date.now()}`,
      productId: product.id,
      sku: world.tag,
      delta: LINE_QTY, // Mintsoft now reports twenty against the ten IMS holds
      imsQty: settled.quantity,
      dryRun: false,
    })

    assert.equal(aligned.applied, true, `a delta on a current basis must apply: ${JSON.stringify(aligned)}`)
    assert.equal(aligned.correctedQty, LINE_QTY)

    const after = await destinationHoldings(db, product.id, destination.id)
    assert.equal(after.quantity, LINE_QTY * 2, 'the aligned units were added')
    assert.equal(
      after.layerValue.toFixed(2),
      (LINE_QTY * 2 * UNIT_COST).toFixed(2),
      `and £${(LINE_QTY * 2 * UNIT_COST).toFixed(2)} of inventory stands behind them`,
    )
  },
)

// ---------------------------------------------------------------------------
// THE RETIRED-ASN CREDIT FOLD (`reconcileRetiredAsnCredit`, goods orders).
//
// The fold holds the order's cost layers (step 6) through the landed-cost revaluation scope and writes
// `wms_asn_line_maps` (step 4). It once took the layers first and the line rows implicitly on its first
// UPDATE, a 6 -> 4 inversion. The counter-party below is a session taking the global order the way a
// receipt does: the ASN header (3) and line row (4), then the order's cost layer (6). It is a raw
// session rather than the real alignment or book-in because those take the purchase order row first,
// which the fold also holds, so they could not reach the ASN rows while the fold is under way.
// ---------------------------------------------------------------------------

test(
  'the retired-ASN credit fold QUEUES behind a holder of the ASN rows that then takes the cost layer, instead of deadlocking',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    const databaseUrl = loadEnv()
    const world = await seedPurchaseAsnWorld('retired')
    const { db, product, warehouse } = world
    const { reconcileRetiredAsnCredit } = await import('@/app/actions/purchase-orders')

    // What an alignment leaves on an ASN that was then retired: units on the shelf with a cost layer,
    // credited to the ASN line, `qtyReceived` still zero, the header closed.
    const order = await world.addPurchaseOrderAsn('retired', LINE_QTY)
    const layer = await db.costLayer.create({
      data: {
        productId: product.id,
        warehouseId: warehouse.id,
        receivedQty: `${LINE_QTY}.000000`,
        remainingQty: `${LINE_QTY}.000000`,
        unitCostBase: UNIT_COST,
        poLineId: order.poLineId,
      },
      select: { id: true },
    })
    await db.stockLevel.update({
      where: { productId_warehouseId: { productId: product.id, warehouseId: warehouse.id } },
      data: { quantity: { increment: LINE_QTY } },
      select: { productId: true },
    })
    await db.wmsAsnLineMap.update({
      where: { id: order.asnLineMapId },
      data: { qtyAccountedViaSnapshot: `${LINE_QTY}.0000` },
    })
    await db.wmsAsnMap.update({ where: { id: order.asnId }, data: { closedAt: new Date() } })

    const holder = await rawSession(databaseUrl)
    const probe = await rawSession(databaseUrl)
    try {
      const holderPid = await backendPid(holder)
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM wms_asn_maps WHERE id = $1 FOR UPDATE', [order.asnId]) // 3
      await holder.query('SELECT id FROM wms_asn_line_maps WHERE id = $1 FOR UPDATE', [order.asnLineMapId]) // 4

      let folded: Awaited<ReturnType<typeof reconcileRetiredAsnCredit>> | null = null
      const folding = reconcileRetiredAsnCredit(order.poId).then((result) => { folded = result })

      await waitForBlockedBackend(probe, {
        blockedBy: [holderPid],
        waitingOn: /wms_asn_(line_)?maps/i,
        describe: 'retired-ASN fold tripwire',
      })

      // THE SECOND HALF OF THE CYCLE. If the fold already holds the layer, this closes it and
      // PostgreSQL aborts one of the two with 40P01.
      let holderError: unknown = null
      try {
        await holder.query('SELECT id FROM cost_layers WHERE id = $1 FOR UPDATE', [layer.id]) // 6
        await holder.query('COMMIT')
      } catch (error) {
        holderError = error
        await holder.query('ROLLBACK')
      }
      await folding

      assert.equal(
        holderError,
        null,
        `the session holding the ASN rows could not take the cost layer: ${String(holderError)}`,
      )
      const outcome = folded as Awaited<ReturnType<typeof reconcileRetiredAsnCredit>> | null
      assert.equal(outcome?.success, true, `the fold must queue and then succeed: ${JSON.stringify(outcome)}`)
      assert.equal(outcome?.foldedQty, LINE_QTY)
      const line = await db.purchaseOrderLine.findUniqueOrThrow({
        where: { id: order.poLineId },
        select: { qtyReceived: true },
      })
      assert.equal(Number(line.qtyReceived), LINE_QTY, 'the credit was folded into the received quantity')
    } finally {
      await holder.end().catch(() => {})
      await probe.end().catch(() => {})
    }
  },
)
