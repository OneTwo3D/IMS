/**
 * o3d-alnk — the email outbox stale-lock reclaim, driven rather than argued.
 *
 * NOTHING IN THIS FILE SENDS AN EMAIL. `sendEmail` is replaced by a fake that appends a label
 * to an array; the real mailer module is never imported by the code under test here because
 * `processPendingEmailOutbox` takes its sender as an injected dependency.
 *
 * THE PROOF IS IN TWO ARMS, following the o3d-8td2 design.
 *
 *   CONTROL — the identical interleaving with the terminal writes behaving as they did BEFORE
 *   this fix (`update({ where: { id } })`, keyed on the id and nothing else). It must reach the
 *   damage: worker A's retryable failure overwrites worker B's SENT, RE-ARMS the row, and a
 *   THIRD copy of the email is delivered on the next tick. Without this arm, the REAL arm's
 *   green could mean the harness never raced at all.
 *
 *   REAL — the same interleaving against the shipped predicate. Worker A's terminal write is
 *   ISSUED and REFUSED (zero rows matched), so B's SENT stands and no third copy is delivered.
 *
 * The difference between REFUSED and SKIPPED is asserted directly: the double records every
 * updateMany, and the test proves the statement was sent with A's token in its WHERE and came
 * back with count 0. A skip would leave no such call, and a skip is not what prevents the
 * SENT -> PENDING overwrite — only a write that fails does.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  EMAIL_OUTBOX_IN_MEMORY_ROWS,
  EMAIL_OUTBOX_UNDELIVERED_REFERENCE_INDEX,
  createEmailOutboxHarnessClient,
  isUndeliveredEmailCollision,
  processPendingEmailOutbox,
  queueEmail,
  type EmailOutboxClient,
  type InMemoryEmailOutboxDelegates,
  type EmailOutboxHarness,
  type EmailOutboxHarnessClient,
  type EmailOutboxRow,
} from '@/lib/email-outbox'

/**
 * EVERY DRAIN IN THIS FILE GOES THROUGH HERE, AND THE PARAMETER TYPE IS THE POINT (o3d-alnk r6).
 *
 * `EmailOutboxHarness` has NO optional members, so a call that forgets one does not compile and
 * cannot quietly fall back to a production dependency. This helper NARROWS — it can only pass a
 * complete harness through — which is the opposite of the "options object widened through a
 * helper" that got past three rounds of guards.
 */
const drain = (harness: EmailOutboxHarness) => processPendingEmailOutbox({ harness })
import { adapterUniqueViolation, legacyUniqueViolation } from '@/tests/helpers/prisma-unique-error'
import { sendEmailWithSmtpSettings } from '@/lib/mailer'
import { startFakeSmtpServer } from './helpers/fake-smtp-server.ts'

// ---------------------------------------------------------------------------
// The in-memory double.
// ---------------------------------------------------------------------------

type Where = Record<string, unknown>

type UpdateManyCall = { where: Where; data: Record<string, unknown>; count: number }

function sameInstant(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  return a === b
}

/** Only the operators `lib/email-outbox.ts` actually builds. An unknown one throws rather than matching. */
function matchesClause(value: unknown, clause: unknown): boolean {
  if (clause !== null && typeof clause === 'object' && !(clause instanceof Date)) {
    for (const [operator, operand] of Object.entries(clause as Record<string, unknown>)) {
      const left = value instanceof Date ? value.getTime() : value
      const right = operand instanceof Date ? operand.getTime() : operand
      if (operator === 'lt') {
        if (!(left !== null && right !== null && (left as number) < (right as number))) return false
      } else if (operator === 'lte') {
        if (!(left !== null && right !== null && (left as number) <= (right as number))) return false
      } else if (operator === 'gte') {
        // o3d-hpeg: the park's `staleReclaimCount >= cap`.
        if (!(left !== null && right !== null && (left as number) >= (right as number))) return false
      } else {
        throw new Error(`test double does not implement operator ${operator}`)
      }
    }
    return true
  }
  return sameInstant(value, clause)
}

/**
 * Apply an updateMany's `data` the way Prisma does, for the one non-literal it uses: o3d-hpeg's
 * `staleReclaimCount: { increment: 1 }`. Any other object-valued field is a literal (a Date).
 */
function applyData(row: EmailOutboxRow, data: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(data)) {
    if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
      const operators = Object.keys(value as Record<string, unknown>)
      if (operators.length !== 1 || operators[0] !== 'increment') {
        throw new Error(`test double does not implement data operator(s) ${operators.join(', ')}`)
      }
      const record = row as unknown as Record<string, number>
      record[field] = (record[field] ?? 0) + ((value as { increment: number }).increment)
      continue
    }
    (row as unknown as Record<string, unknown>)[field] = value
  }
}

function matchesWhere(row: EmailOutboxRow, where: Where): boolean {
  for (const [field, clause] of Object.entries(where)) {
    if (field === 'OR') {
      const branches = clause as Where[]
      if (!branches.some((branch) => matchesWhere(row, branch))) return false
      continue
    }
    if (!matchesClause((row as unknown as Record<string, unknown>)[field], clause)) return false
  }
  return true
}

type MakeClientOptions = {
  /**
   * Model the PRE-FIX terminal write. `settleClaimedEmail` builds a WHERE carrying the claim
   * (`lockedBy`); with this on, the double drops every fencing column from that WHERE and keys
   * on the id alone — which is literally what `update({ where: { id: email.id } })` did. This is
   * how the CONTROL arm reaches the damage without the production code being edited.
   */
  legacyUnfencedTerminalWrites?: boolean
  suppressions?: Record<string, { id: string; reason: string }>
  /**
   * MAKE THE `emailSuppression.upsert` THROW — ONCE, and only the first time (r22).
   *
   * That upsert runs INSIDE the drain's `try`, AFTER the sender has returned an invalid-recipient
   * failure. It is one of the two post-send writes whose throw the `catch` used to label "a thrown
   * send". The hook runs BEFORE the throw, so a test can hand the row to another worker in the same
   * instant and make the `catch`'s own settlement land on a row it no longer owns.
   */
  throwOnFirstSuppressionUpsert?: () => void
  /**
   * MAKE THE FIRST TERMINAL `updateMany` THROW — the other post-send write (r22).
   *
   * "Terminal" means any updateMany that is not the claim, i.e. one whose `data.status` is not
   * PROCESSING. Only the FIRST is failed, because the `catch` issues a terminal write of its own and
   * a double that threw for that one too would abort the drain instead of reaching `recordConflict`.
   */
  throwOnFirstTerminalWrite?: () => void
  /** MAKE EVERY TERMINAL `updateMany` THROW, including the drain's catch's own settlement write. */
  throwOnEveryTerminalWrite?: boolean
  /**
   * MAKE THE FIRST `emailSuppression.findUnique` THROW — the read between the claim and the sender
   * (r30, Codex r29 MEDIUM 1).
   *
   * Until r30 that read sat OUTSIDE the drain's `try`, so this hook aborted the whole batch: the
   * rejection escaped `processPendingEmailOutbox`, the claimed row stayed PROCESSING until stale
   * reclamation, and no activity record was written. The hook runs BEFORE the throw so a test can
   * also hand the row to another worker in the same instant.
   */
  throwOnFirstSuppressionLookup?: () => void
  /**
   * COMMIT THE FIRST TERMINAL `updateMany` AND THEN THROW — a LOST RESPONSE (r30, Codex r29
   * MEDIUM 2).
   *
   * `throwOnFirstTerminalWrite` above throws INSTEAD of writing, which is the easy half: the row is
   * untouched, so a later CAS from the `catch` still finds the claim. This option is the half no test
   * reached — the write LANDS (status settled, `lockedBy` cleared) and only its ANSWER is lost. The
   * `catch`'s own CAS then matches zero rows because THIS worker already settled the row, and a
   * telemetry line that reads a reclaim out of that zero is inventing a rival.
   */
  commitThenThrowOnFirstTerminalWrite?: () => void
  /**
   * PAUSE INSIDE THE FIRST `emailSuppression.findUnique` — the read that sits between the claim and
   * the sender (r28).
   *
   * This used to be done by ASSIGNING over `client.emailSuppression.findUnique` after the mint, which
   * is precisely the time-of-check/time-of-use hole Codex r27 HIGH 2 named: a minted client no longer
   * holds the caller's delegate objects, so a post-mint swap reaches nothing. A double's own hook is
   * the honest way to say "answer, but let another worker in first", and it is how the two other
   * pause points in this file already work.
   */
  pauseOnFirstSuppressionLookup?: () => Promise<void>
  /**
   * MAKE THE CLAIM READ-BACK THROW — the one-row lookup `diagnoseClaimLoss` issues when a terminal
   * write matched nothing (r30).
   *
   * It is identified the way the double can identify it: a `findMany` with an `id` and no `orderBy`,
   * which is not the sweep. The mint's own probes have that shape too, so this is off while minting.
   * A diagnostic that THROWS would abort the batch — the very defect MEDIUM 1 was about — so the
   * failure has to become an ANSWER instead.
   */
  throwOnClaimReadBack?: () => void
  /**
   * MAKE `emailOutbox.create` THROW — for the `queueEmail` collision proofs (r28).
   *
   * Also formerly an assignment onto the minted client. The double calls this instead, so the failure
   * is built into the delegate the mint proved rather than bolted onto the client afterwards.
   */
  createThrows?: () => never
  /**
   * o3d-hpeg — PAUSE INSIDE THE FIRST RECLAIM ATTEMPT, before it is applied: an `updateMany` taking a
   * PROCESSING row to PROCESSING. That is the one window in which a reclaimer has already SWEPT the
   * row (and so holds a copy of its `staleReclaimCount`) but has not yet written; another worker's
   * reclaim landing there is what a cap checked on the swept copy would miss.
   */
  pauseBeforeFirstReclaim?: () => Promise<void>
  /** Attempt history: make `emailOutboxAttempt.create` throw for these events (the history write failing, not the send). */
  failAttemptEvents?: readonly string[]
  /** Attempt history: make `emailOutboxAttempt.findMany` (the suppression branch's read) throw. */
  failAttemptReads?: boolean
  /** Build the client WITHOUT an attempt delegate: the behaviour before the history existed. */
  noAttemptDelegate?: boolean
}

async function makeClient(rows: EmailOutboxRow[], options: MakeClientOptions = {}): Promise<{
  client: EmailOutboxHarnessClient
  rows: EmailOutboxRow[]
  updateManyCalls: UpdateManyCall[]
  created: Record<string, unknown>[]
  attempts: Record<string, unknown>[]
}> {
  const store = rows.map((row) => ({ ...row }))
  /**
   * THE SUPPRESSION ROWS, AS A STORE RATHER THAN A LOOKUP TABLE (r26). The mint proves a delegate
   * is in-memory by putting a row into the array the delegate reports and asking the delegate for
   * it, so both delegates have to READ an array this double can hand over.
   */
  const suppressionStore: Record<string, unknown>[] = Object.entries(options.suppressions ?? {})
    .map(([email, suppression]) => ({ ...suppression, email }))
  const updateManyCalls: UpdateManyCall[] = []
  const created: Record<string, unknown>[] = []
  const attemptStore: Record<string, unknown>[] = []
  let terminalWriteFailed = false
  let terminalWriteCommitLost = false
  let suppressionUpsertFailed = false
  let suppressionLookupPaused = false
  let suppressionLookupFailed = false
  let reclaimPaused = false
  /**
   * THE MINT'S PROBE IS NOT A DRAIN, so no interleaving hook may fire inside it. The proof reads
   * `findUnique` three times (empty store, sentinel, sentinel removed), and a pause that fired there
   * would run a drain against a client that does not exist yet.
   */
  let minting = true

  const delegates: InMemoryEmailOutboxDelegates = {
    emailOutbox: {
      async findMany(args: unknown) {
        const { where, orderBy, take } = args as { where: Where; orderBy?: unknown; take?: number }
        if (options.throwOnClaimReadBack && !minting && orderBy === undefined && where.id !== undefined) {
          options.throwOnClaimReadBack()
          throw new Error('the row could not be read back')
        }
        void orderBy
        const matched = store.filter((row) => matchesWhere(row, where))
        return matched.slice(0, take ?? matched.length).map((row) => ({ ...row }))
      },
      async updateMany(args: unknown) {
        const { where, data } = args as { where: Where; data: Record<string, unknown> }
        if (options.commitThenThrowOnFirstTerminalWrite && data.status !== 'PROCESSING' && !terminalWriteCommitLost) {
          terminalWriteCommitLost = true
          // THE WRITE LANDS — this models a COMMIT whose answer was lost, not a write that never
          // happened. `settleClaimedEmail` clears `lockedBy`, so the row stops matching the claim.
          let committed = 0
          for (const row of store) {
            if (!matchesWhere(row, where)) continue
            applyData(row, data)
            committed += 1
          }
          updateManyCalls.push({ where, data, count: committed })
          options.commitThenThrowOnFirstTerminalWrite()
          throw new Error('the settlement write committed and its answer was lost')
        }
        if (options.throwOnEveryTerminalWrite && data.status !== 'PROCESSING') {
          throw new Error('the settlement write could not reach the database')
        }
        if (options.throwOnFirstTerminalWrite && data.status !== 'PROCESSING' && !terminalWriteFailed) {
          terminalWriteFailed = true
          options.throwOnFirstTerminalWrite()
          throw new Error('the settlement write could not reach the database')
        }
        if (options.pauseBeforeFirstReclaim && !minting && !reclaimPaused
          && where.status === 'PROCESSING' && data.status === 'PROCESSING') {
          reclaimPaused = true
          await options.pauseBeforeFirstReclaim()
        }
        const effectiveWhere: Where = options.legacyUnfencedTerminalWrites && 'lockedBy' in where
          ? { id: where.id }
          : where
        let count = 0
        for (const row of store) {
          if (!matchesWhere(row, effectiveWhere)) continue
          applyData(row, data)
          count += 1
        }
        updateManyCalls.push({ where, data, count })
        return { count }
      },
      async create(args: unknown) {
        if (options.createThrows) options.createThrows()
        const { data } = args as { data: Record<string, unknown> }
        created.push(data)
        return data
      },
      // THE WITNESS (r26). `store` IS where this delegate reads and writes; handing it over is what
      // lets the mint prove that, instead of believing a `writesTo` field this file used to pass.
      [EMAIL_OUTBOX_IN_MEMORY_ROWS]: () => store,
    },
    emailSuppression: {
      async findUnique(args: unknown) {
        const { where } = args as { where: { email: string } }
        if (options.throwOnFirstSuppressionLookup && !minting && !suppressionLookupFailed) {
          suppressionLookupFailed = true
          options.throwOnFirstSuppressionLookup()
          throw new Error('the suppression lookup could not reach the database')
        }
        if (options.pauseOnFirstSuppressionLookup && !minting && !suppressionLookupPaused) {
          suppressionLookupPaused = true
          await options.pauseOnFirstSuppressionLookup()
        }
        return (suppressionStore.find((row) => row.email === where.email) ?? null) as never
      },
      async upsert(args: unknown) {
        if (options.throwOnFirstSuppressionUpsert && !suppressionUpsertFailed) {
          suppressionUpsertFailed = true
          options.throwOnFirstSuppressionUpsert()
          throw new Error('the suppression upsert could not reach the database')
        }
        const { where, create } = args as { where: { email: string }; create: Record<string, unknown> }
        if (!suppressionStore.some((row) => row.email === where.email)) suppressionStore.push({ ...create })
        return {}
      },
      [EMAIL_OUTBOX_IN_MEMORY_ROWS]: () => suppressionStore,
    },
    emailOutboxAttempt: {
      async create(args: unknown) {
        const { data } = args as { data: Record<string, unknown> }
        if (options.failAttemptEvents?.includes(String(data.event)) || options.failAttemptEvents?.includes('*')) throw new Error(`the attempt history write for ${String(data.event)} failed`)
        attemptStore.push({ ...data })
        return data
      },
      async findMany(args: unknown) {
        const { where } = args as { where: { emailOutboxId: string } }
        if (options.failAttemptReads) throw new Error('the attempt history read failed')
        return attemptStore.filter((row) => row.emailOutboxId === where.emailOutboxId).map((row) => ({ ...row })) as never
      },
      [EMAIL_OUTBOX_IN_MEMORY_ROWS]: () => attemptStore,
    },
  }

  /**
   * MINTED, NOT ASSEMBLED (r18), AND PROVEN RATHER THAN DECLARED (r26). `harness.client` is the
   * branded `EmailOutboxHarnessClient`, and the only expression that has that type is this call —
   * an object literal does not compile there and is refused at runtime as well. The mint now puts
   * a row of its own into each store above and asks the delegate for it back, which is why this is
   * awaited. SINCE r28 THE CLIENT DOES NOT HOLD THESE OBJECTS: it holds frozen facades over the five
   * methods, captured at mint time, so a test cannot swap a method on afterwards and have the drain
   * call it — every interleaving hook this file needs is therefore a hook INSIDE the double above.
   */
  const client = await createEmailOutboxHarnessClient({
    emailOutbox: delegates.emailOutbox,
    emailSuppression: delegates.emailSuppression,
    ...(options.noAttemptDelegate ? {} : { emailOutboxAttempt: delegates.emailOutboxAttempt }),
  })
  minting = false

  return { client, rows: store, updateManyCalls, created, attempts: attemptStore }
}

/**
 * r26 THE FINDING, DRIVEN AGAINST THE REAL CLIENT (Codex r25 HIGH).
 *
 * `@/lib/db` is NOT mocked in this file, so these are the genuine Prisma delegates — the exact pair
 * the finding named. Until r26 this call minted: the mint read a `writesTo: { kind: 'in-memory' }`
 * field, believed it, and handed back a REGISTERED client, so `processPendingEmailOutbox` would
 * sweep the live queue with the harness's fake sender and stamp real customer email SENT. Three
 * rounds of server-side attestation on the OTHER arm were bypassed by this one call, which never
 * touched them.
 *
 * NO QUERY IS ISSUED HERE, by either arm: the refusal lands on a member a Prisma delegate does not
 * have, before the mint asks the delegate anything.
 */
test('r26: the REAL production delegates cannot be minted, whatever the call declares', async () => {
  const { db } = await import('@/lib/db')
  const mint = createEmailOutboxHarnessClient as unknown as (input: unknown) => Promise<unknown>

  await assert.rejects(
    () => mint({ emailOutbox: db.emailOutbox, emailSuppression: db.emailSuppression }),
    /`emailOutbox` does not present an in-process row store/,
    'the production delegates were minted',
  )

  // THE CALL FROM THE FINDING, VERBATIM. The declaration is not merely disbelieved — there is no
  // field to write, and an unknown member is refused by name so nobody can think they declared one.
  await assert.rejects(
    () => mint({
      emailOutbox: db.emailOutbox,
      emailSuppression: db.emailSuppression,
      writesTo: { kind: 'in-memory' },
    }),
    /unknown member\(s\) writesTo/,
    'a production client declared in-memory was minted',
  )

  // NON-VACUITY: the doubles this whole file drives are minted by the same function, so the rule
  // refuses production rather than refusing everything.
  const fixture = await makeClient([makeRow()])
  assert.ok(fixture.client.emailOutbox, 'the in-memory double could not be minted either')
})


function makeRow(overrides: Partial<EmailOutboxRow> = {}): EmailOutboxRow {
  return {
    id: 'email-1',
    kind: 'ACCOUNTING_INVOICE',
    toEmail: 'customer@example.test',
    subject: 'Invoice INV-1',
    html: 'queued',
    attachments: null,
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    status: 'PENDING',
    attempts: 0,
    availableAt: new Date('2026-09-10T09:00:00.000Z'),
    processingStartedAt: null,
    lockedBy: null,
    staleReclaimCount: 0,
    sendEnteredAt: null,
    ...overrides,
  }
}

const T0 = new Date('2026-09-10T10:00:00.000Z')
/** Past A's 15-minute stale cutoff, so B's reclaim is granted on elapsed time. */
const T_RECLAIM = new Date('2026-09-10T10:16:00.000Z')
/** After the 60s first backoff a re-armed row would carry, so a third tick can deliver. */
const T_THIRD_TICK = new Date('2026-09-10T10:20:00.000Z')

/** Neither `prepareQueuedEmail` nor `logActivity` is under test; both are stubbed out. */
const noPrepare = async () => null
const noLog = async () => undefined

type PauseWorld = {
  /** Fake delivery log. One entry per call to the injected sender. NOTHING reaches SMTP. */
  deliveries: string[]
  /** The precondition this proof must reach: worker B actually got the row. */
  reclaimHappened: boolean
  /** Worker A's counters, after it resumed from the stalled socket. */
  workerA: {
    processed: number
    sent: number
    failed: number
    conflicted: number
    conflictedWithoutSend: number
    unresolvedAfterSend: number
    unresolvedWithoutSend: number
  }
  /** The row, after A resumed and after the third tick. */
  statusAfterAResumed: string
  deliveriesAfterThirdTick: string[]
  /** A's terminal updateMany, if it was issued at all. */
  workerATerminalWrite: UpdateManyCall | undefined
  row: EmailOutboxRow
}

/**
 * The interleaving from the issue, run end to end.
 *
 *   t0      worker A claims the row and calls sendEmail; the socket stalls
 *   t0+16m  worker B (running INSIDE A's stalled send) finds the row stale, reclaims it,
 *           sends a second copy and settles SENT
 *   t0+16m  A's send finally returns a RETRYABLE failure and A tries to settle PENDING+backoff
 *   t0+20m  a third tick drains whatever the row now is
 */
async function runPauseInterleaving(options: MakeClientOptions): Promise<PauseWorld> {
  const deliveries: string[] = []
  const { client, rows, updateManyCalls } = await makeClient([makeRow({ kind: 'PURCHASE_ORDER' })], options)
  let reclaimHappened = false

  const workerA = await drain({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      deliveries.push('worker-A')
      // Worker A is on the socket. Worker B's whole run happens here.
      const workerB = await drain({
        client,
        now: () => T_RECLAIM,
        prepareQueuedEmail: noPrepare,
        logActivity: noLog,
        async sendEmail() {
          deliveries.push('worker-B')
          return { success: true }
        },
      })
      reclaimHappened = workerB.processed === 1 && workerB.sent === 1
      // ...and only now does A's send come back, retryably.
      return { success: false, error: 'SMTP read timeout' }
    },
  })

  const statusAfterAResumed = rows[0].status
  const workerATerminalWrite = updateManyCalls.find(
    (call) => 'lockedBy' in call.where && (call.data.status === 'PENDING' || call.data.status === 'FAILED'),
  )

  await drain({
    client,
    now: () => T_THIRD_TICK,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      deliveries.push('third-tick')
      return { success: true }
    },
  })

  return {
    deliveries,
    reclaimHappened,
    workerA,
    statusAfterAResumed,
    deliveriesAfterThirdTick: deliveries,
    workerATerminalWrite,
    row: rows[0],
  }
}

// ---------------------------------------------------------------------------
// ARM 1 — CONTROL. The harness reaches the damage.
// ---------------------------------------------------------------------------

test('CONTROL: with the pre-fix unfenced terminal write, the slow worker re-arms a SENT row and a third copy goes out', async () => {
  const world = await runPauseInterleaving({ legacyUnfencedTerminalWrites: true })

  assert.equal(world.reclaimHappened, true, 'the contended path was not reached: worker B never got the row')
  assert.deepEqual(
    world.deliveries.slice(0, 2),
    ['worker-A', 'worker-B'],
    'the reclaim itself already costs a duplicate delivery — that part no fence can prevent',
  )

  // The finding: A's write LANDED, over B's SENT.
  assert.equal(world.workerATerminalWrite?.count, 1, "worker A's unfenced terminal write matched the row")
  assert.equal(world.workerA.failed, 1, 'and A scored it as a normal failure')
  assert.equal(world.workerA.conflicted, 0)
  assert.equal(world.statusAfterAResumed, 'PENDING', "B's SENT was overwritten with a re-armed PENDING")

  // ...and the re-arm is AN unbounded part, the one a fence can close: the row fires again on an
  // ordinary tick, with no further stale window and no further over-running worker. It is not THE
  // unbounded part — successive elapsed-time reclaims are unbounded independently of it, with the fence
  // shipped (see the r37 three-worker test below, and o3d-hpeg). r38 corrected "the unbounded part".
  assert.deepEqual(
    world.deliveriesAfterThirdTick,
    ['worker-A', 'worker-B', 'third-tick'],
    'three copies of one email — the duplication is not bounded at two',
  )
})

// ---------------------------------------------------------------------------
// ARM 2 — REAL. The fenced-out worker's write is refused.
// ---------------------------------------------------------------------------

test('REAL: the reclaimed worker is refused its terminal write, so SENT stands and nothing is re-armed', async () => {
  const world = await runPauseInterleaving({})

  // Non-vacuity first: the identical race really did happen against the shipped code.
  assert.equal(world.reclaimHappened, true, 'the contended path was not reached: worker B never got the row')
  assert.deepEqual(world.deliveries.slice(0, 2), ['worker-A', 'worker-B'])

  assert.equal(world.workerA.conflicted, 1, "worker A's outcome is recorded, not silent")
  assert.equal(world.workerA.failed, 0, 'and it is NOT counted as a delivery failure of the row it no longer owns')
  assert.equal(world.statusAfterAResumed, 'SENT', "worker B's SENT stands")
  assert.equal(world.row.lockedBy, null, 'the settled row holds no claim')

  assert.deepEqual(
    world.deliveriesAfterThirdTick,
    ['worker-A', 'worker-B'],
    'no third copy: the row was never re-armed',
  )
})

// ---------------------------------------------------------------------------
// r37 (Codex r36 HIGH 2) found that successive reclaims were UNBOUNDED: each reclaim resets the row's
// window, so the reclaimer is itself reclaimable one window later. This file used to PROVE that with
// three workers each stalled inside the next one's run, and three copies delivered from one row.
//
// o3d-hpeg CAPS IT, and the same three-worker chain is now the proof of the cap:
//
//   t0      A claims, enters the sender, does not return
//   t0+16m  B finds the row stale, RECLAIMS it (staleReclaimCount 0 -> 1), enters the sender
//   t0+32m  C finds the row stale AGAIN — and is REFUSED: the reclaim's own WHERE requires the count
//           to be below EMAIL_MAX_STALE_RECLAIMS. C PARKS the row instead, and never enters the sender.
//
// TWO copies, not three: the holder and one reclaimer. On current development this test is RED — C
// reclaims and delivers a third copy — which is the whole of o3d-hpeg.
// ---------------------------------------------------------------------------

/** A second stale window past B's own claim — the point at which C would have reclaimed. */
const T_RECLAIM_2 = new Date('2026-09-10T10:32:00.000Z')
/** Far past any window or backoff: a parked row that were retried would be delivered here. */
const T_FOURTH_TICK = new Date('2026-09-10T12:00:00.000Z')

test('o3d-hpeg: successive reclaims are CAPPED — the third worker is refused, the row PARKED, two copies at most', async () => {
  const deliveries: string[] = []
  const logged: Array<Record<string, unknown>> = []
  const { client, rows, updateManyCalls } = await makeClient([makeRow({ kind: 'PURCHASE_ORDER' })])
  let bReclaimed = false
  let workerB: Awaited<ReturnType<typeof drain>> | undefined
  let workerC: Awaited<ReturnType<typeof drain>> | undefined
  let countWhenCArrived: number | undefined

  const workerA = await drain({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: async (entry: Record<string, unknown>) => { logged.push(entry) },
    async sendEmail() {
      deliveries.push('worker-A')
      workerB = await drain({
        client,
        now: () => T_RECLAIM,
        prepareQueuedEmail: noPrepare,
        logActivity: async (entry: Record<string, unknown>) => { logged.push(entry) },
        async sendEmail() {
          deliveries.push('worker-B')
          countWhenCArrived = rows[0].staleReclaimCount
          // C's ENTIRE run happens inside B's stalled send, a second stale window later — exactly
          // where r37's C reclaimed and delivered a third copy.
          workerC = await drain({
            client,
            now: () => T_RECLAIM_2,
            prepareQueuedEmail: noPrepare,
            logActivity: async (entry: Record<string, unknown>) => { logged.push(entry) },
            async sendEmail() {
              deliveries.push('worker-C')
              return { success: true }
            },
          } as unknown as EmailOutboxHarness)
          return { success: false, error: 'SMTP read timeout' }
        },
      })
      bReclaimed = workerB.processed === 1
      // A's send SUCCEEDS, after its row was parked; B's (above) fails, so only A has a delivered copy to report.
      return { success: true }
    },
  })

  // NON-VACUITY: the chain was walked to exactly the step the cap exists for.
  assert.equal(bReclaimed, true, "worker B never reclaimed A's row, so the chain was not entered at all")
  assert.equal(countWhenCArrived, 1, "B's reclaim was counted, IN the claim — so C met a row at the cap")

  // THE BOUND. The holder and one reclaimer; C never entered the sender.
  assert.deepEqual(deliveries, ['worker-A', 'worker-B'],
    'a third copy was delivered: the second reclaim was granted, so the chain is still unbounded (o3d-hpeg)')
  assert.equal(workerC?.processed, 0, 'C claimed nothing')
  assert.equal(workerC?.parked, 1, 'C parked the row instead of reclaiming it')

  // THE ROW IS PARKED, and says why, and the losers' settlements were refused.
  assert.equal(rows[0].status, 'PARKED_SEND_CAP')
  assert.equal(rows[0].lockedBy, null, 'the parked row carries no claim, so no stale holder can settle it')
  assert.equal(rows[0].staleReclaimCount, 1, 'counted once, and the refusal did not count')
  assert.match(String((rows[0] as unknown as { lastError?: string }).lastError), /send cap/)
  assert.equal(workerA.sent + (workerB?.sent ?? 0), 0, 'neither stale holder could settle the parked row')

  // THE TWO STALE HOLDERS DELIVERED AFTER THE PARK, AND THE ROW SAYS SO (a delivered copy must not be visible only on stderr). They are reported as
  // parked, not as "reclaimed", and the note is on the parked row, conditional on it still being parked.
  assert.equal(workerA.conflicted + (workerB?.conflicted ?? 0), 2, 'both refused settlements are counted')
  const parkedError = String((rows[0] as unknown as { lastError?: string }).lastError)
  assert.match(parkedError, /Parked at the send cap/, 'the original park reason is kept')
  assert.equal(parkedError.match(/DELIVERED after the park/g)?.length, 1, 'one note, for the one delivered copy (B\'s send failed)')
  const deliveredEntries = logged.filter((entry) => entry.action === 'email_outbox_delivered_after_park')
  assert.equal(deliveredEntries.length, 1)
  assert.equal(deliveredEntries[0].entityId, 'email-1')

  // AN OPERATOR IS TOLD, BY NAME.
  const parkedEntries = logged.filter((entry) => entry.action === 'email_outbox_parked_send_cap')
  assert.equal(parkedEntries.length, 1)
  assert.equal(parkedEntries[0].level, 'ERROR')
  assert.equal(parkedEntries[0].entityId, 'email-1')
  assert.match(String(parkedEntries[0].description), /email-outbox-parked\.ts --row email-1/)

  // THE CLAIMS: one first claim that did not count, one reclaim that did, and C's reclaim REFUSED.
  const reclaims = updateManyCalls.filter((call) => call.where.status === 'PROCESSING' && call.data.status === 'PROCESSING' && !('toEmail' in call.where))
  assert.deepEqual(reclaims.map((call) => call.count), [1, 0], 'B\'s reclaim matched; C\'s was refused by its WHERE')
  assert.deepEqual(reclaims.map((call) => (call.where as { staleReclaimCount?: unknown }).staleReclaimCount),
    [{ lt: 1 }, { lt: 1 }], 'and the cap is IN each reclaim statement')

  // AND A PARKED ROW IS NEVER RETRIED AUTOMATICALLY — however far the clock goes.
  await drain({
    client,
    now: () => T_FOURTH_TICK,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      deliveries.push('fourth-tick')
      return { success: true }
    },
  })
  assert.deepEqual(deliveries, ['worker-A', 'worker-B'], 'a parked row was picked up again by a later drain')
  assert.equal(rows[0].status, 'PARKED_SEND_CAP')
})

test('o3d-hpeg: a first claim does not count, and neither does an ordinary retry of a PENDING row', async () => {
  const deliveries: string[] = []
  const { client, rows } = await makeClient([makeRow()])
  const first = await drain({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      deliveries.push('first')
      return { success: false, error: 'SMTP 451 try later' }
    },
  })
  assert.equal(first.failed, 1, 'PRECONDITION: the first attempt failed retryably')
  assert.equal(rows[0].status, 'PENDING')
  assert.equal(rows[0].staleReclaimCount, 0, 'a first claim is not a reclaim')

  const retry = await drain({
    client,
    now: () => T_THIRD_TICK,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      deliveries.push('retry')
      return { success: true }
    },
  })
  assert.equal(retry.sent, 1)
  assert.deepEqual(deliveries, ['first', 'retry'])
  assert.equal(rows[0].staleReclaimCount, 0, 'a retry after a settled failure is a claim of a PENDING row, not a reclaim')
  assert.equal(rows[0].status, 'SENT')
})

test('o3d-hpeg: the cap is checked by the RECLAIM STATEMENT, not on the swept copy — a reclaim landing in between refuses the sweeper', async () => {
  // B sweeps the stale row while its count is 0, then pauses before writing. In that gap C reclaims
  // (0 -> 1) and enters the sender, and C's claim is itself stale by B's clock. A cap checked on B's
  // swept copy (count 0) would let B reclaim a SECOND time and enter the sender a third; the cap in
  // B's own WHERE sees the row as it stands, refuses, and B parks it instead.
  const deliveries: string[] = []
  const T_C = new Date('2026-09-10T10:16:00.000Z')
  const T_B = new Date('2026-09-10T10:40:00.000Z')
  let cInSender: () => void = () => undefined
  const cEnteredSender = new Promise<void>((resolve) => { cInSender = resolve })
  let releaseC: () => void = () => undefined
  const cMayReturn = new Promise<void>((resolve) => { releaseC = resolve })
  let workerC: Promise<Awaited<ReturnType<typeof drain>>> | undefined

  const { client, rows } = await makeClient(
    [makeRow({ kind: 'PURCHASE_ORDER', status: 'PROCESSING', processingStartedAt: T0, lockedBy: 'holder-A', sendEnteredAt: T0 })],
    {
      async pauseBeforeFirstReclaim() {
        workerC = drain({
          client,
          now: () => T_C,
          prepareQueuedEmail: noPrepare,
          logActivity: noLog,
          async sendEmail() {
            deliveries.push('worker-C')
            cInSender()
            await cMayReturn
            return { success: true }
          },
        })
        await cEnteredSender
      },
    },
  )

  const workerB = await drain({
    client,
    now: () => T_B,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      deliveries.push('worker-B')
      return { success: true }
    },
  })
  releaseC()
  await workerC

  assert.ok(workerC, 'PRECONDITION: C ran inside B\'s pause')
  assert.deepEqual(deliveries, ['worker-C'], 'B entered the sender after C\'s reclaim: the cap was read off a stale copy')
  assert.equal(workerB.processed, 0)
  assert.equal(workerB.parked, 1, 'B found the row at the cap and parked it')
  assert.equal(rows[0].staleReclaimCount, 1, 'one reclaim, ever')
  assert.equal(rows[0].status, 'PARKED_SEND_CAP')
})

test('REAL: the fenced-out terminal write is ISSUED AND REFUSED, not skipped', async () => {
  // These are different, and only one of them prevents the SENT -> PENDING overwrite. A skip
  // would be an `if` in front of the write, which is a read-then-write check and therefore
  // racy; a refusal is the database evaluating the predicate under the row lock.
  const world = await runPauseInterleaving({})

  assert.notEqual(world.workerATerminalWrite, undefined, 'worker A never issued its terminal write at all')
  const call = world.workerATerminalWrite!
  assert.equal(call.count, 0, 'the write was issued and matched zero rows')
  assert.equal(call.where.status, 'PROCESSING', 'the WHERE repeats the claimed status')
  assert.equal(typeof call.where.lockedBy, 'string', 'the WHERE carries a holder identity')
  assert.notEqual(call.where.lockedBy, world.row.lockedBy, "and it is not the identity the row now holds")
  assert.ok(call.where.processingStartedAt instanceof Date, 'the WHERE pins the claim instant')
  assert.equal(call.data.status, 'PENDING', 'the write it was refused was precisely the re-arm')
})

test('REAL: the fence refuses a writer whose TOKEN no longer matches, even when the claim instant does', async () => {
  // Makes `lockedBy` independently load-bearing. In the reclaim interleaving above BOTH halves
  // of the fence move together (a reclaim necessarily writes a later `processingStartedAt`), so
  // that proof alone cannot tell which half refused the write. Here only the identity differs:
  // the claim instant is untouched, so a fence built on the timestamp alone would let the write
  // land. This is the state a future settlement that forgot to null `processingStartedAt` would
  // leave behind, and the reason the column exists rather than the timestamp being trusted as an
  // identity — a timestamp is not one.
  const { client, rows, updateManyCalls } = await makeClient([makeRow({ kind: 'PURCHASE_ORDER' })])
  const outcome = await drain({
    client, now: () => T0, prepareQueuedEmail: noPrepare, logActivity: noLog,
    async sendEmail() {
      rows[0].lockedBy = 'another-worker'
      return { success: false, error: 'SMTP read timeout' }
    },
  })

  assert.equal(outcome.conflicted, 1)
  assert.equal(outcome.failed, 0)
  assert.equal(rows[0].status, 'PROCESSING', 'the row was not re-armed under the new holder')
  assert.equal(updateManyCalls.at(-1)?.count, 0, 'the terminal write was issued and refused')
})

test('REAL: the fence refuses a writer whose CLAIM INSTANT no longer matches, even when the token does', async () => {
  // The mirror image, making `processingStartedAt` independently load-bearing.
  const { client, rows, updateManyCalls } = await makeClient([makeRow({ kind: 'PURCHASE_ORDER' })])
  const outcome = await drain({
    client, now: () => T0, prepareQueuedEmail: noPrepare, logActivity: noLog,
    async sendEmail() {
      rows[0].processingStartedAt = new Date(T0.getTime() + 1)
      return { success: false, error: 'SMTP read timeout' }
    },
  })

  // ROUND 33 (Codex MEDIUM): THIS IS NOT A RECLAIM AND THE COUNTERS NO LONGER SAY IT IS. The row
  // still carries THIS worker's token — that is the whole point of the case — so nothing here
  // establishes that another worker ever held it, and `describeClaimLoss` has said "NOT a reclaim"
  // in words since r30 while `conflicted` went on asserting one. The refusal is still counted; what
  // changed is which count it lands in.
  assert.equal(outcome.conflicted, 0, 'a row rewritten under this worker\'s own token is not a takeover')
  assert.equal(outcome.unresolvedAfterSend, 1, 'the refused terminal write was not counted at all')
  assert.equal(outcome.failed, 0)
  assert.equal(updateManyCalls.at(-1)?.count, 0, 'the terminal write was issued and refused')
})

/**
 * The pause proof above drives ONE of the three settle paths (a retryable failure). All three
 * write terminally, so all three must refuse — a fence on two of them is the repo's dominant
 * defect class: one rule with several writers, only one of them fixed. Driven, not asserted by
 * inspection: each case reclaims the row from inside worker A's send and then lets A return the
 * way that case returns.
 */
for (const settlePath of ['a successful send', 'a failed send', 'a thrown send'] as const) {
  test(`REAL: the fence refuses the terminal write of ${settlePath} too`, async () => {
    const deliveries: string[] = []
    const { client, rows, updateManyCalls } = await makeClient([makeRow({ kind: 'PURCHASE_ORDER' })])
    let reclaimHappened = false

    const workerA = await drain({
      client, now: () => T0, prepareQueuedEmail: noPrepare, logActivity: noLog,
      async sendEmail() {
        deliveries.push('worker-A')
        const workerB = await drain({
          client, now: () => T_RECLAIM, prepareQueuedEmail: noPrepare, logActivity: noLog,
          async sendEmail() { deliveries.push('worker-B'); return { success: true } },
        })
        reclaimHappened = workerB.processed === 1 && workerB.sent === 1
        if (settlePath === 'a successful send') return { success: true }
        if (settlePath === 'a failed send') return { success: false, error: 'SMTP read timeout' }
        throw new Error('connection reset')
      },
    })

    assert.equal(reclaimHappened, true, 'the contended path was not reached')
    assert.deepEqual(deliveries, ['worker-A', 'worker-B'])
    assert.deepEqual(
      {
        processed: workerA.processed,
        sent: workerA.sent,
        failed: workerA.failed,
        conflicted: workerA.conflicted,
        conflictedWithoutSend: workerA.conflictedWithoutSend,
        unresolvedAfterSend: workerA.unresolvedAfterSend,
        unresolvedWithoutSend: workerA.unresolvedWithoutSend,
      },
      {
        processed: 1,
        sent: 0,
        failed: 0,
        conflicted: 1,
        conflictedWithoutSend: 0,
        unresolvedAfterSend: 0,
        unresolvedWithoutSend: 0,
      },
      'a worker that no longer owns the row scores neither a send nor a failure OF THAT ROW, and it '
      + 'HAD touched the socket, so the refusal is the one that makes a duplicate delivery possible',
    )
    assert.equal(rows[0].status, 'SENT', "worker B's outcome stands")
    assert.equal(updateManyCalls.at(-1)?.count, 0, 'the terminal write was issued and refused')
  })
}

test('REAL: a worker that still holds its claim settles normally', async () => {
  // The fence must cost the uncontended path nothing, or the two arms above would be
  // indistinguishable from "terminal writes never work".
  const deliveries: string[] = []
  const { client, rows } = await makeClient([makeRow()])
  const outcome = await drain({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      deliveries.push('only-worker')
      return { success: true }
    },
  })

  assert.deepEqual(outcome, {
    processed: 1,
    sent: 1,
    failed: 0,
    parked: 0,
    conflicted: 0,
    conflictedWithoutSend: 0,
    unresolvedAfterSend: 0,
    unresolvedWithoutSend: 0,
  })
  assert.deepEqual(deliveries, ['only-worker'])
  assert.equal(rows[0].status, 'SENT')
  assert.equal(rows[0].lockedBy, null)
  assert.equal(rows[0].processingStartedAt, null)
})

test('REAL: each claim mints a distinct holder identity, so two runs of one cron are distinguishable', async () => {
  // The integration outbox's `lockedBy` is a per-DUTY constant ('xero-accounting-sync'), which
  // leaves `lockedAt` as the only discriminator. This queue's token is per CLAIM.
  const { client, rows, updateManyCalls } = await makeClient([makeRow()])
  await drain({
    client, now: () => T0, prepareQueuedEmail: noPrepare, logActivity: noLog,
    async sendEmail() { return { success: false, error: 'retry me' } },
  })
  const firstToken = updateManyCalls.find((call) => call.data.lockedBy != null)?.data.lockedBy
  rows[0].status = 'PENDING'
  rows[0].availableAt = new Date('2026-09-10T09:00:00.000Z')

  await drain({
    client, now: () => T0, prepareQueuedEmail: noPrepare, logActivity: noLog,
    async sendEmail() { return { success: false, error: 'retry me' } },
  })
  const tokens = updateManyCalls.filter((call) => call.data.lockedBy != null).map((call) => call.data.lockedBy)

  assert.equal(tokens.length, 2, 'both runs claimed')
  assert.equal(typeof firstToken, 'string')
  assert.notEqual(tokens[0], tokens[1], 'two claims of the same row by the same duty must not share an identity')
})

// ---------------------------------------------------------------------------
// The suppression writer — the one that used to write without ever claiming.
// ---------------------------------------------------------------------------

test('the suppression write is fenced too, and no longer fires before the claim', async () => {
  const { client, rows, updateManyCalls } = await makeClient(
    [makeRow()],
    { suppressions: { 'customer@example.test': { id: 'sup-1', reason: 'hard bounce' } } },
  )

  const outcome = await drain({
    client, now: () => T0, prepareQueuedEmail: noPrepare, logActivity: noLog,
    async sendEmail() {
      throw new Error('a suppressed recipient must never reach the sender')
    },
  })

  assert.deepEqual(outcome, {
    processed: 1,
    sent: 0,
    failed: 1,
    parked: 0,
    conflicted: 0,
    conflictedWithoutSend: 0,
    unresolvedAfterSend: 0,
    unresolvedWithoutSend: 0,
  })
  assert.equal(rows[0].status, 'FAILED')
  // Order matters: the FIRST write is the claim, the SECOND is the suppression settlement.
  // Before o3d-alnk the suppression FAILED was written first, through an unfenced update on a
  // row this worker had not claimed — so it could clobber another worker's live PROCESSING row.
  assert.equal(updateManyCalls.length, 2)
  assert.equal(updateManyCalls[0].data.status, 'PROCESSING', 'the claim comes first')
  assert.equal(updateManyCalls[1].data.status, 'FAILED')
  assert.equal(updateManyCalls[1].where.lockedBy, updateManyCalls[0].data.lockedBy, 'and the settlement is fenced on it')
})

test('a reclaimed worker cannot write a suppression FAILED over the winner', async () => {
  // Same shape as the pause proof, on the other terminal write: worker A claims, and the
  // suppression lookup is where it pauses.
  let reclaimHappened = false
  // THE PAUSE IS A HOOK IN THE DOUBLE, NOT A SWAP ON THE CLIENT (r28). It fires on the FIRST
  // suppression lookup only, so worker B — started from inside it — takes the suppressed branch
  // normally and settles the row it has just reclaimed.
  const { client, rows } = await makeClient(
    [makeRow({ kind: 'PURCHASE_ORDER' })],
    {
      suppressions: { 'customer@example.test': { id: 'sup-1', reason: 'hard bounce' } },
      pauseOnFirstSuppressionLookup: async () => {
        const workerB = await drain({
          client, now: () => T_RECLAIM, prepareQueuedEmail: noPrepare, logActivity: noLog,
          async sendEmail() { return { success: true } },
        })
        reclaimHappened = workerB.processed === 1
      },
    },
  )

  const workerA = await drain({
    client, now: () => T0, prepareQueuedEmail: noPrepare, logActivity: noLog,
    async sendEmail() { throw new Error('unreachable') },
  })

  assert.equal(reclaimHappened, true, 'the contended path was not reached')
  assert.equal(workerA.failed, 0)
  assert.equal(rows[0].lockedBy, null, "the row is settled and holds worker B's outcome, not A's")

  // THE TELEMETRY, WHICH THIS PROOF USED TO LEAVE UNASSERTED (r18, Codex MEDIUM).
  //
  // NEITHER WORKER CALLED THE SENDER on this interleaving: the suppression lookup sits between the
  // claim and the send, both workers took the suppressed branch, and A's `sendEmail` throws if it is
  // ever reached. So A lost its claim having put NOTHING on the wire. Counting that as `conflicted`
  // told an operator "a duplicate delivery is likely" about a drain that delivered nothing at all,
  // and the log said this worker "was on the SMTP socket" when it had never opened one. The fact is
  // real and worth counting — it is a lost claim — but it is a DIFFERENT fact, so it has its own
  // counter and its own sentence.
  assert.equal(
    workerA.conflicted,
    0,
    'a claim lost BEFORE any send was attempted was counted as one that makes a duplicate delivery possible',
  )
  assert.equal(workerA.conflictedWithoutSend, 1, "worker A's lost claim is still recorded, not silent")
})

test('r18: the two conflict counters are told apart by whether the SMTP socket was touched', async () => {
  // The mirror of the proof above, on the path that DID reach the sender. Same fence, same refusal,
  // different fact — and the counters have to disagree, or neither of them means anything.
  const { client, rows } = await makeClient([makeRow()])
  let sends = 0

  const workerA = await drain({
    client, now: () => T0, prepareQueuedEmail: noPrepare, logActivity: noLog,
    async sendEmail() {
      sends += 1
      // Reclaimed while A is on the socket, exactly as in the pause proof.
      rows[0].lockedBy = 'another-worker'
      return { success: false, error: 'SMTP read timeout' }
    },
  })

  assert.equal(sends, 1, 'the contended path was not reached: the sender was never called')
  assert.equal(workerA.conflicted, 1, 'a claim lost AFTER the send is the one that makes a duplicate possible')
  assert.equal(workerA.conflictedWithoutSend, 0)
})

// ---------------------------------------------------------------------------
// The enqueue guard.
// ---------------------------------------------------------------------------

test('queueEmail reports a duplicate undelivered row as already_queued rather than throwing', async () => {
  const client = (await makeClient([], {
    createThrows: () => {
      throw adapterUniqueViolation(['kind', 'referenceType', 'referenceId'], {
        modelName: 'EmailOutbox',
        constraintName: EMAIL_OUTBOX_UNDELIVERED_REFERENCE_INDEX,
      })
    },
  })).client

  assert.deepEqual(
    await queueEmail(
      { kind: 'ACCOUNTING_INVOICE', to: 'C@Example.test ', subject: 's', html: 'h', referenceType: 'SalesOrder', referenceId: 'order-1' },
      { client },
    ),
    { queued: false, reason: 'already_queued' },
  )
})

test('queueEmail still succeeds, and normalises the recipient, when no duplicate exists', async () => {
  const { client, created } = await makeClient([])
  assert.deepEqual(
    await queueEmail(
      { kind: 'INVOICE', to: '  Customer@Example.TEST ', subject: 's', html: 'h', referenceType: 'SalesOrder', referenceId: 'order-1' },
      { client },
    ),
    { queued: true },
  )
  assert.equal(created.length, 1)
  assert.equal(created[0].toEmail, 'customer@example.test')
})

test('queueEmail re-throws a unique violation that is not the undelivered-reference index', async () => {
  const client = (await makeClient([], {
    createThrows: () => {
      throw adapterUniqueViolation(['id'], { modelName: 'EmailOutbox' })
    },
  })).client
  await assert.rejects(
    () => queueEmail({ kind: 'INVOICE', to: 'c@example.test', subject: 's', html: 'h' }, { client }),
    /Unique constraint failed/,
    'swallowing every P2002 here would turn an unrelated conflict into a silently dropped email',
  )
})

test('the collision predicate matches both P2002 shapes and nothing else', async () => {
  // The adapter shape is what production actually produces (o3d-5od); the query-engine shape is
  // kept working so a swapped adapter does not silently disable the guard.
  assert.equal(
    isUndeliveredEmailCollision(adapterUniqueViolation(['kind', 'referenceType', 'referenceId'], {
      constraintName: EMAIL_OUTBOX_UNDELIVERED_REFERENCE_INDEX,
    })),
    true,
  )
  assert.equal(
    isUndeliveredEmailCollision(legacyUniqueViolation(EMAIL_OUTBOX_UNDELIVERED_REFERENCE_INDEX)),
    true,
  )
  assert.equal(
    isUndeliveredEmailCollision(legacyUniqueViolation(['kind', 'referenceType', 'referenceId'])),
    true,
  )
  // Near misses, all false.
  assert.equal(isUndeliveredEmailCollision(adapterUniqueViolation(['kind', 'referenceType'])), false)
  assert.equal(isUndeliveredEmailCollision(adapterUniqueViolation(['email'], { modelName: 'EmailSuppression' })), false)
  assert.equal(isUndeliveredEmailCollision(new Error('boom')), false)
  assert.equal(isUndeliveredEmailCollision(null), false)
})

// ---------------------------------------------------------------------------
// The migration's LAYOUT, asserted about the file (o3d-alnk r6, Codex MEDIUM).
// ---------------------------------------------------------------------------

/**
 * WHY THIS IS A TEST ABOUT TEXT, AND NOT ABOUT A DATABASE.
 *
 * The review's finding was that `ALTER TABLE ... ADD COLUMN "lockedBy"` sat before the migration's
 * explicit `BEGIN`, so a fired refusal would leave the column behind while the HINT claimed nothing
 * was applied. Measured against a real throwaway, that DID NOT reproduce: `prisma migrate deploy`
 * sends the whole file as one simple query, PostgreSQL wraps a multi-statement simple query in an
 * implicit transaction, and an inner BEGIN does not start a second one — so the pre-BEGIN ALTER
 * rolled back with everything else. `tests/concurrency` proves the atomicity end to end.
 *
 * WHICH IS EXACTLY WHY THE POSITION NEEDS A TEST OF ITS OWN. The safety depends on an execution
 * detail of the runner, and no database assertion can tell the two layouts apart while that detail
 * holds. A runner that sent statements SEPARATELY would half-apply the old layout precisely as the
 * review described. So the property asserted here is the one that survives either runner: NOTHING
 * THAT CHANGES ANYTHING RUNS BEFORE THE TRANSACTION. Hoist the ALTER back out and this goes red;
 * no database is needed and none is touched.
 */
/**
 * NORMALISED ONCE, HERE, BEFORE ANY OFFSET IS TAKEN (r41 MEDIUM 2). r40 found `\nBEGIN;` on the RAW
 * text and normalised the slice afterwards, so on a CRLF checkout `begin` landed on the `\n` INSIDE the
 * `\r\n`, the slice ended with a LONE `\r` that `/\r\n/g` cannot match, and the comparison failed with a
 * diff whose two context lines were byte-different but VISUALLY IDENTICAL. Fail-closed, but the
 * robustness claim in the block below was false. Normalising the source once fixes both.
 */
const FENCE_MIGRATION_SQL = normaliseForByteComparison(readFileSync(
  fileURLToPath(new URL('../prisma/migrations/20260910120000_email_outbox_claim_fence/migration.sql', import.meta.url)),
  'utf8',
))

/**
 * THE WHOLE MIGRATION IS PINNED BYTE FOR BYTE, AND THERE IS NO PARSER (r40, widened in r42).
 *
 * THREE CONSECUTIVE ROUNDS WERE LOST INSIDE ONE FUNCTION (r41 LOW 3 — r40 said four and listed three;
 * r40 is the round that REMOVED it, not a fourth loss), EVERY ONE OF THEM A PARSE-EQUIVALENCE ERROR
 * against PostgreSQL's lexer rather than a mistake about the rule being enforced:
 *
 *   r37 blanked string contents and then hunted mutating verbs — `EXECUTE 'UPDATE ...'` runs the
 *       literal, so the verb hid inside a blanked span;
 *   r38 pinned the region to a token skeleton but stripped whole `--` lines BEFORE parsing strings —
 *       a multiline HINT ending `\n--'; EXECUTE ...; RAISE NOTICE '\n` had the middle line deleted and
 *       the two halves rejoined into the expected skeleton;
 *   r39 wrote a single-pass scanner and got `standard_conforming_strings` BACKWARDS. Measured on
 *       PostgreSQL 17.11: with scs OFF, `SELECT 'a\'' , length('a\'')` yields `a'` and 2 — the SERVER
 *       ENDS the string there, while the scanner read the trailing `''` as a doubled quote and ran ON,
 *       swallowing the bytes the server executes. The independent review built a working false pass on
 *       exactly that: a HINT terminator of `it.\''; END IF; EXECUTE $q$CREATE TABLE ...$q$; PERFORM ';
 *       END IF; -- ';` produced a byte-identical skeleton while the CREATE ran, unconditionally and
 *       outside the IF, before BEGIN (`PWNED TABLE COUNT: 1` with scs off; 0 with it on).
 *   …and the same class was open in two more places nobody had exploited yet: double-quoted
 *       identifiers (`"x--"` is an identifier to the server and a comment opener to the scanner),
 *       adjacent string continuation across a newline, and `$` as an identifier continuation byte.
 *
 * SO THE PARSER IS GONE RATHER THAN REPAIRED. A tokenizer here only ever bought ONE thing — letting the
 * refusal's operator PROSE change without updating this test — and that was already worth very little:
 * r38 conceded that any edit to the refusal's own SQL fails this test until the test is updated, and
 * the HINT's prose is separately pinned, sentence by sentence, by the recovery-order test below. What it
 * COST was an unbounded equivalence surface against a lexer with escape strings, dollar quoting,
 * nesting block comments, quoted identifiers and a GUC that changes how a plain quote parses. The
 * region is a fixed file in this repository: nothing in it legitimately varies between runs, machines
 * or environments. So it is compared BYTE FOR BYTE against a pinned copy, and the class of defect ends.
 *
 * WHAT THIS COSTS, STATED PLAINLY. Every edit to the migration — including a comment, a typo fix, or a
 * word of the HINT, inside the transaction as much as before it — fails this test until
 * `tests/fixtures/email-outbox-claim-fence-migration.sql` is updated in the same commit. That is the
 * intended friction: this file decides whether anything can run outside the all-or-nothing transaction,
 * and the diff is exactly what a reviewer should be made to read. The migration ends at its final
 * `COMMIT;` with no trailing newline, and so does the pin; the fixture's README says so, and the
 * assertion below names it, because a tool that appends one would otherwise produce a diff whose last
 * line looks identical.
 *
 * AND UPDATING THE PIN IS NOT THE ONLY THING A HINT EDIT MUST SATISFY (r41 LOW 2 — r40 said "there is
 * no wording rule left to satisfy", and that is FALSE). With the pin resynced, the recovery-order test
 * below still fails on a HINT whose steps are transposed, whose step 5 is deleted, or whose one unsafe
 * wording is un-negated: five exact step strings, the negation count and the ordering all still apply.
 * The byte pin replaced the SCANNER of this region, not the rules about what the remedy must say.
 *
 * NORMALISATION IS LINE ENDINGS AND A BOM, AND NOTHING ELSE, AND IT HAPPENS BEFORE ANY OFFSET IS TAKEN
 * (r41 MEDIUM 2). `\r\n` (or a lone `\r`) becomes `\n` and a leading U+FEFF is dropped. r40 did the
 * normalising AFTER slicing at an offset found in the raw text, so on a CRLF checkout the slice ended
 * with a lone `\r`, the comparison failed, and the printed diff showed two context lines that were
 * byte-different and visually identical — a false FAILURE, and a false robustness claim in this very
 * paragraph. The source is now normalised once, at the read. No whitespace collapsing, no comment
 * handling, no quote handling — those are the passes that produced the three findings above.
 *
 * WHAT THIS DOES NOT ESTABLISH. It says nothing about whether the migration's SQL is CORRECT — only that
 * it is unchanged. The statements INSIDE the transaction are also asserted by name below (and driven
 * against a real database by tests/concurrency), and everything after the line that CLOSES the
 * transaction must be empty — a partition this paragraph once described as "before" and "inside" only,
 * which read as complete while an appended `CREATE TABLE` after the terminator passed every test in this
 * file (r41 MEDIUM 1, executed).
 *
 * AND "EXHAUSTIVELY BY POSITION" WAS THE WRONG CLAIM (r42 MEDIUM 1). The three slices do partition every
 * byte of the file, and r41 offered that as completeness. It is not: partitioning says nothing about
 * whether `[begin, commit)` is ONE transaction. A line reading `END;` inside it closes the transaction —
 * `END` IS `COMMIT` to PostgreSQL, measured: `BEGIN; CREATE a; END; CREATE b; COMMIT;` as one simple
 * query commits BOTH, the second on its own — and `COMMIT ;`, `COMMIT WORK;` and lowercase `end;` do the
 * same. Every one of those passed r41.
 *
 * SO THE PIN WAS WIDENED TO THE WHOLE FILE RATHER THAN THE SCAN BEING SHARPENED (r42). The first fix
 * written for this was a line-anchored regex — "exactly one line closes a transaction" — and it was
 * measured before it was trusted. It fails on any closer its line pattern does not anchor, for example
 * one that is not at the start of its line:
 * `UPDATE ...; COMMIT; CREATE TABLE evil;` on ONE line is invisible to it, the payload commits on its
 * own, the tail is still empty and the prefix pin is untouched. That is the same defect in its fourth
 * spelling, and it is what a regex over this file will keep being. The region before `BEGIN;` was
 * already pinned; pinning the REST of the file costs the same kind of friction and removes the last
 * parse decision: there is no longer any statement in this file whose boundaries this test has to find.
 *
 * WHAT THE SCAN BELOW IS FOR, NOW THAT IT CARRIES NOTHING. The terminator and opener counts are kept as
 * a SECOND, weaker check that names the specific hazard in its failure message. They are not what makes
 * the property hold — the byte pin is — and their false-failure modes are known and measured: a
 * `COMMIT;`-shaped line inside a block comment, inside a multi-line string literal, or inside a
 * dollar-quoted body is COUNTED (all three go red; a false failure is the safe direction and the price
 * of not parsing), while a `-- COMMIT;` line is not matched (the pattern allows only spaces and tabs
 * before the keyword), as the server ignores it too.
 *
 * ITS BLIND SPOT IS WIDER THAN "NOT AT THE START OF ITS LINE". The pattern needs the keyword after
 * nothing but spaces and tabs AND a `;` as the last thing on the line, so it also misses a closer with a
 * trailing comment that does not itself end in `;` (`END; -- close early`), and one preceded by any
 * other whitespace, such as a form feed. Those matter only when the pin has been resynced.
 */
const MIGRATION_FIXTURE = fileURLToPath(
  new URL('./fixtures/email-outbox-claim-fence-migration.sql', import.meta.url),
)

/** Line endings and a BOM, and nothing else — see the block above for why nothing else. */
function normaliseForByteComparison(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

/**
 * THE SAME NORMALISATION, ON RAW BYTES (r42 MEDIUM 3). r41 claimed to compare "the encoded buffers"
 * while both sides had already been DECODED by `readFileSync(…, 'utf8')`: invalid sequences collapse to
 * U+FFFD at the read, and re-encoding a decoded string cannot recover them, so `Buffer.from(a).equals(
 * Buffer.from(b))` was exactly `a === b` for well-formed text and strictly WEAKER for lone surrogates.
 * The claim was a no-op. Rather than withdraw it, the comparison now reads both files as BUFFERS and
 * normalises on bytes, so two files that differ on disk cannot compare equal. `EF BB BF` (a BOM) is
 * dropped at the start; `0D 0A` and a lone `0D` become `0A`.
 */
function normaliseBytes(raw: Buffer): Buffer {
  const withoutBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
    ? raw.subarray(3)
    : raw
  const out = Buffer.alloc(withoutBom.length)
  let length = 0
  for (let at = 0; at < withoutBom.length; at += 1) {
    if (withoutBom[at] === 0x0d) {
      out[length] = 0x0a
      length += 1
      if (withoutBom[at + 1] === 0x0a) at += 1
      continue
    }
    out[length] = withoutBom[at]
    length += 1
  }
  return out.subarray(0, length)
}

const FENCE_MIGRATION_BYTES = normaliseBytes(readFileSync(
  fileURLToPath(new URL('../prisma/migrations/20260910120000_email_outbox_claim_fence/migration.sql', import.meta.url)),
))


/**
 * Where two byte strings that are NOT equal first differ, for a human. A whole-file `assert.equal` prints
 * an unreadable diff, so the first differing LINE is shown with its neighbours.
 *
 * THE POSITION COMES FROM THE BYTES, NOT FROM THE DECODED TEXT. Two different invalid UTF-8 bytes both
 * decode to U+FFFD, so a line diff of the decoded strings finds no difference at all and used to report
 * a line past the end of the file, with identical context on both sides. When the text around the
 * position looks the same, the differing bytes are printed in hex instead.
 */
function describeByteDifference(actual: Buffer, pinned: Buffer): string {
  let offset = 0
  while (offset < actual.length && offset < pinned.length && actual[offset] === pinned[offset]) offset += 1
  // `\n` is never part of a multi-byte UTF-8 sequence, so counting it in the shared prefix gives the line.
  const at = actual.subarray(0, offset).filter((byte) => byte === 0x0a).length
  const actualLines = actual.toString('utf8').split('\n')
  const pinnedLines = pinned.toString('utf8').split('\n')
  const context = (lines: string[]) => lines.slice(Math.max(0, at - 2), at + 3)
    .map((line, index) => `${Math.max(1, at - 1) + index}: ${line}`).join('\n')
  const hex = (bytes: Buffer) => bytes.subarray(offset, offset + 8).toString('hex') || '(end of file)'
  const bytesOnly = actualLines[at] === pinnedLines[at]
    ? `\n\nThe decoded text of that line is the same on both sides; the BYTES differ at offset ${offset}: `
      + `pinned ${hex(pinned)}, migration ${hex(actual)}.`
    : ''
  return `First difference at line ${at + 1}.${bytesOnly}\n\n--- pinned\n${context(pinnedLines)}`
    + `\n\n+++ migration\n${context(actualLines)}`
}

test('the pin failure message locates a difference that only the bytes show', () => {
  const invalid = (byte: number) => Buffer.concat([Buffer.from('one\nA'), Buffer.from([byte]), Buffer.from('B\nthree')])
  const bytesOnly = describeByteDifference(invalid(0xff), invalid(0xfe))
  assert.match(bytesOnly, /^First difference at line 2\./)
  assert.match(bytesOnly, /offset 5: pinned fe420a7468726565, migration ff420a7468726565\./)

  const textual = describeByteDifference(Buffer.from('one\ntwo'), Buffer.from('one\ntoo'))
  assert.match(textual, /^First difference at line 2\./)
  assert.doesNotMatch(textual, /BYTES differ/, 'a difference the text shows needs no hex')
})

test('the migration changes NOTHING before its transaction begins (o3d-alnk r6)', () => {
  const begin = FENCE_MIGRATION_SQL.indexOf('\nBEGIN;')
  assert.ok(begin > 0, 'the migration no longer has an explicit BEGIN')

  // THE TERMINATOR IS FOUND BY WHAT IT DOES, NOT BY ONE SPELLING (r42 MEDIUM 1, measured by the review).
  // r41 located it with `indexOf('\nCOMMIT;')`, so a line reading `END;` — which ENDS THE TRANSACTION
  // exactly as COMMIT does — left `commit` pointing at the real terminator further down: the payload
  // after `END;` sat INSIDE `[begin, commit)`, the tail was still empty, and the pin was untouched.
  //
  // THIS SCAN IS NOT WHAT CLOSES THAT HOLE — THE WHOLE-FILE PIN IS. This line-anchored regex misses any
  // closer it does not anchor: one that is not at the start of its line
  // (`UPDATE ...; COMMIT; CREATE TABLE evil;`), one followed by a trailing comment that does not end in
  // `;` (`END; -- close early`), or one behind whitespace other than spaces and tabs (a form feed). And
  // it counts a `COMMIT;`-shaped line inside a block comment, a multi-line literal or a dollar-quoted
  // body (all false failures — the safe direction). It is kept because when the pin fails it is useful
  // to be told WHICH hazard is present; it is not kept as evidence of anything. A `--` comment line
  // cannot match, since only spaces and tabs may precede the keyword, and nothing here is interpreted.
  //
  // AND THE RESIDUAL IS STATED RATHER THAN PAPERED OVER, because it was measured: an author who plants
  // `UPDATE ...; COMMIT; CREATE TABLE evil;` on one line AND resyncs the pin in the same commit passes
  // both this scan and the pin. That is the X8 residual the review has already accepted in its general
  // form — no in-repo test can tell an authorised edit of this file from an unauthorised one in the same
  // commit — and the answer to it is the diff a reviewer reads, not another assertion here. The
  // line-anchored forms (`END;`, `COMMIT ;`, `COMMIT WORK;`, `end;`) ARE still caught even when the pin
  // is resynced, which is why the scan stays.
  const TRANSACTION_TERMINATOR = /^[ \t]*(?:COMMIT|END)\b[^\n]*;[ \t]*$/gim
  const terminators = [...FENCE_MIGRATION_SQL.slice(begin).matchAll(TRANSACTION_TERMINATOR)]
  assert.equal(
    terminators.length,
    1,
    `the transaction region closes ${terminators.length} times, not once. COMMIT and END are the SAME `
    + 'statement to PostgreSQL, so a second one — in any spelling, any case — ends the transaction early '
    + 'and everything after it commits on its own, outside the all-or-nothing block this migration '
    + `depends on: ${JSON.stringify(terminators.map((match) => match[0]))}`,
  )
  const commit = begin + terminators[0].index
  assert.ok(commit > begin, 'the migration no longer closes its transaction after opening it')

  // THE ONLY STATEMENT OUT THERE IS THE READ-ONLY REFUSAL, and it is out there so that
  // `migrate deploy` can print its message at all (see the migration's own comment).
  //
  // ASSERTED AS BYTES, AGAINST A PINNED COPY (r40). Rounds 37-39 each asserted this property through a
  // parser of the region, and each parser diverged from PostgreSQL's lexer somewhere an attacker could
  // reach: verbs hidden inside blanked literals, a `--` inside a multiline string deleting the line that
  // carried an EXECUTE, and an escape-string divergence that swallowed a `CREATE TABLE` outright. There
  // is no version of that idea worth defending here, because the region is a FIXED FILE: it cannot vary
  // legitimately, so the honest assertion is that it is UNCHANGED, byte for byte, and the diff below is
  // what a reviewer reads when it is not. See the block over `MIGRATION_FIXTURE` for the full
  // history and for what this costs.
  const wholeMigration = FENCE_MIGRATION_SQL
  const pinned = normaliseForByteComparison(readFileSync(MIGRATION_FIXTURE, 'utf8'))
  // …and the same file as RAW BYTES, which is what the comparison below actually uses.
  const wholeMigrationBytes = FENCE_MIGRATION_BYTES
  const pinnedBytes = normaliseBytes(readFileSync(MIGRATION_FIXTURE))

  // A pin that had been emptied, truncated to the comment preamble, or reduced to the DO block alone
  // would still "match" a region edited to match it, so the pin's own shape is asserted first.
  assert.ok(
    pinned.length > 15_000,
    `the pinned migration text is ${pinned.length} characters, which is not this file — a short or `
    + 'emptied pin would certify whatever the migration happens to say',
  )
  // AND IT ENDS THE WAY THE MIGRATION ENDS (r41 LOW 4; DERIVED in r42 LOW 3). The migration stops at its
  // final `COMMIT;`, so the pin normally has no trailing newline, and an editor that appends one would
  // otherwise fail with a diff whose last line looks identical. It is derived from the migration rather
  // than asserted absolutely, so that this and the byte comparison can never be unsatisfiable together.
  assert.equal(
    pinned.endsWith('\n'),
    wholeMigration.endsWith('\n'),
    wholeMigration.endsWith('\n')
      ? 'the migration ends with a newline and the pinned copy does not — append one to '
        + 'tests/fixtures/email-outbox-claim-fence-migration.sql'
      : 'the pinned copy has gained a trailing newline that the migration does not have. The migration '
        + 'ends mid-line, at its final COMMIT;, so strip the final newline from '
        + 'tests/fixtures/email-outbox-claim-fence-migration.sql (see '
        + 'tests/fixtures/email-outbox-claim-fence-migration.README.md)',
  )
  for (const landmark of ['-- o3d-alnk-sql-block: refuse-ambiguous-processing', 'RAISE EXCEPTION',
    'USING DETAIL =', 'HINT =', 'END\n$$;', '-- o3d-alnk-sql-block-end', '\nBEGIN;',
    'ALTER TABLE "email_outbox" ADD COLUMN "lockedBy" TEXT;',
    'CREATE UNIQUE INDEX "email_outbox_undelivered_reference_uq"', '\nCOMMIT;']) {
    assert.ok(
      pinned.includes(landmark),
      `the pinned migration text does not contain ${JSON.stringify(landmark)}, so it is not a copy of the `
      + 'file this test is about',
    )
  }

  // COMPARED AS BYTES THAT WERE READ AS BYTES (r42 MEDIUM 3). r41 wrote this as
  // `Buffer.from(decodedString)` on both sides, which is a no-op: `readFileSync(…, 'utf8')` has already
  // collapsed any invalid sequence to U+FFFD, and re-encoding cannot recover it — measured by the review,
  // on-disk `41 FF 42` and `41 FE 42` compared EQUAL. Both files are now read as buffers and normalised
  // on bytes, so two files that differ on disk cannot compare equal here. The decoded strings above are
  // kept only for the human-readable diff.
  if (!wholeMigrationBytes.equals(pinnedBytes)) {
    assert.fail(
      'THIS MIGRATION HAS CHANGED. What runs before its transaction opens runs OUTSIDE the all-or-nothing '
      + 'block, and a transaction closed early (COMMIT or END, in any spelling, anywhere on a line) makes '
      + 'everything after it commit on its own — so the whole file is pinned rather than parsed. If the '
      + 'change is deliberate, read it as a reviewer would and copy the file into '
      + 'tests/fixtures/email-outbox-claim-fence-migration.sql in the same commit.'
      + `\n\n${describeByteDifference(wholeMigrationBytes, pinnedBytes)}`,
    )
  }

  // AND NOTHING AT ALL FOLLOWS THE FINAL `COMMIT;` (r41 MEDIUM 1, executed by the review). The two
  // slices this test reads are `[0, begin)` and `[begin, commit)`; the TAIL was read by nothing, and
  // appending `CREATE TABLE r40_post_commit_pwned (x int);` after the last `COMMIT;` left every test in
  // this file green. An explicit `COMMIT;` inside a multi-statement simple query ENDS the implicit
  // transaction, so a statement after it commits on its own — under both runner models this file's
  // docstring distinguishes, and in flat contradiction of the migration's own PART 2 rationale ("every
  // statement that changes anything is inside this transaction"). The region after the terminator must
  // therefore be EMPTY apart from whitespace, which also refuses a second `BEGIN;`/`COMMIT;` pair
  // appended after it.
  const afterTransaction = FENCE_MIGRATION_SQL.slice(commit + terminators[0][0].length)
  assert.equal(
    afterTransaction.trim(),
    '',
    // r42 LOW 4: this refuses ANY non-whitespace after the terminator — a trailing comment or a stray
    // `;` as well as a statement — so it says what it checked rather than diagnosing what it found.
    'there is text after the line that closes the migration\'s transaction, and this test refuses all of '
    + 'it: an explicit COMMIT (or END) ends the implicit transaction a multi-statement simple query runs '
    + 'in, so anything after it commits on its own even when the refusal fires. If what follows is only a '
    + 'comment, move it above the terminator. '
    + `What follows: ${JSON.stringify(afterTransaction)}`,
  )
  // …and exactly one transaction is OPENED, so the pair cannot be moved rather than added. (r42: r41
  // said "opened and closed" and counted `^COMMIT;$`, which is what `END;` walked past. Closing is
  // counted above, by the spelling-insensitive scan.)
  //
  // r42 LOW 6: counted over the WHOLE file and nothing is interpreted (a `--` comment line cannot match,
  // since only spaces and tabs may precede the keyword). A future comment that puts `BEGIN;` alone on a line fails this — closed, with a
  // message that names the lines it counted rather than asserting what they mean.
  const opens = [...FENCE_MIGRATION_SQL.matchAll(/^[ \t]*BEGIN\b[^\n]*;[ \t]*$/gim)]
  assert.equal(
    opens.length, 1,
    `the migration opens a transaction ${opens.length} times, not once: `
    + `${JSON.stringify(opens.map((match) => match[0]))}`,
  )

  // NON-VACUITY: the statements that DO change things are inside, and the one the review named is
  // checked by name rather than by "nothing was found outside".
  const inTransaction = FENCE_MIGRATION_SQL.slice(begin, commit)
  assert.match(inTransaction, /ALTER TABLE "email_outbox" ADD COLUMN "lockedBy" TEXT;/)
  assert.match(inTransaction, /CREATE UNIQUE INDEX "email_outbox_undelivered_reference_uq"/)
  assert.match(inTransaction, /UPDATE "email_outbox" a/)

  // And the HINT no longer claims the whole migration is one transaction, because it is not: the
  // guard is deliberately outside it. What it claims is what is true — nothing was applied.
  //
  // READ OFF THE PRE-TRANSACTION SLICE, NOT THE WHOLE FILE (round 33). Whole-file, this passed as
  // long as SOME hint anywhere in the migration said so — including one inside the transaction,
  // where it would be false — while the guard that actually prints on a refusal said something
  // else. The claim belongs to the statement that makes it, so it is checked there.
  const refusalBlock = FENCE_MIGRATION_SQL.slice(0, begin)
  // `(?:[^']|'')*` and not `[^']*`: the HINT is one SQL string literal containing DOUBLED quotes
  // (`migration''s`, `winner''s`), so a character class that forbids every quote stops at the first of
  // them and the claim below is never found. r37 added three such words ahead of this sentence.
  assert.match(
    refusalBlock,
    /HINT = '(?:[^']|'')*Nothing was applied: this check is the migration''s first statement/,
  )
  assert.equal(
    [...FENCE_MIGRATION_SQL.matchAll(/Nothing was applied: this check is the migration''s first statement/g)].length,
    1,
    'that claim is made more than once in the migration, and only the copy before BEGIN is true of the '
    + 'statement it is attached to',
  )
})

// ---------------------------------------------------------------------------
// r37 (Codex r36 HIGH 1) — THE REFUSAL'S OWN REMEDY COULD CAUSE THE DUPLICATE IT REFUSES TO RISK.
//
// The HINT's first remedy was "let the drain settle these claims (it does so within its stale window)".
// The stale window is an ELIGIBILITY THRESHOLD, NOT A SETTLEMENT DEADLINE: waiting settles nothing, it
// only makes the rows reclaimable — and until this migration succeeds the only drain in the build is the
// UNFENCED one, which then re-sends every one of them and (unfenced) can re-arm the row on top. So the
// remedy instructed an operator into the exact duplicate delivery the refusal exists to prevent.
//
// WHAT IS ASSERTED HERE (restated in r38 — this paragraph used to call the check "an ABSENCE plus an
// ORDERED PRESENCE rather than a wording match", and to say the steps were located by their numbered
// markers; neither was true of r37's code). Both halves ARE wording checks, on text this test pins:
//   * the one known unsafe phrase, "let the drain settle", may appear only as "do not let the drain
//     settle" (a count, because the HINT names the old advice in order to forbid it), and the
//     parenthetical that carried the error may not appear at all. A paraphrase of the old advice is not
//     matched by either;
//   * the safe remedy is pinned POSITIVELY: the numbered markers are exactly (1)..(5), each step's
//     opening text appears exactly once, in order, and re-enabling the drain strictly follows the
//     redeploy (r38; r37 pinned only steps 1-3 and the `--rolled-back` token). A positive, exact
//     requirement fails on a rewording rather than letting it through, which is why this half carries
//     the test and the first half is only a regression check.
// ---------------------------------------------------------------------------

test('r37/r38: the refusal gives all five recovery steps in order, and its one known unsafe wording appears only negated', () => {
  const begin = FENCE_MIGRATION_SQL.indexOf('\nBEGIN;')
  assert.ok(begin > 0, 'the migration no longer has an explicit BEGIN')
  // THE LITERAL'S FORM IS PINNED BEFORE ITS CONTENT IS READ (r41 LOW 5). The regex below is the last
  // PostgreSQL-string model left on the sanctioned path: it understands a plain `'…'` with doubled
  // quotes and nothing else. An unreviewed change cannot reach it — the byte pin refuses that — but an
  // author who resyncs the pin and rewrites the HINT as `E'…'`, `U&'…'` or `$h$…$h$`, or puts a
  // backslash in it, would get a `remedy` that is NOT the text the server prints while all five step
  // checks below certify it. Rather than grow the model into another lexer (the mistake of r37-r39),
  // the literal's OPENING is restricted to a plain quote — four prefixes refused by name — and, since
  // r42, its CLOSE is required to be the end of the whole value. The prefix list is an ENUMERATION and
  // is described as one: it refuses four ways of opening a different kind of literal, and it said nothing
  // about a SECOND literal concatenated after the first until the rule below was added (r42 MEDIUM 2).
  const refusal = FENCE_MIGRATION_SQL.slice(0, begin)
  for (const rejected of ["HINT = E'", "HINT = e'", "HINT = U&'", "HINT = u&'", 'HINT = $']) {
    assert.ok(
      !refusal.includes(rejected),
      `the refusal's HINT is written as ${JSON.stringify(rejected)}…, a literal form the reader below does `
      + 'not model: it understands a plain quoted string with doubled quotes and nothing else, so the '
      + 'text it checks would not be the text the server prints. Keep the HINT a plain \'…\' literal',
    )
  }
  // r42 LOW 5: this used to assert `=== 1` with a message that read "more than once", so a HINT written
  // `HINT =\n'…'` or `HINT  = '…'` (count 0) was reported as the opposite of what happened.
  const hintOpenings = [...refusal.matchAll(/HINT\s*=\s*/g)].length
  assert.equal(
    hintOpenings,
    1,
    hintOpenings === 0
      ? 'the refusal before BEGIN no longer assigns a HINT in a form this reader can find (`HINT = ` with '
        + 'single spaces). Keep the spelling, or the remedy below is read from nothing'
      : `the refusal assigns HINT ${hintOpenings} times before BEGIN, so the reader below may capture the `
        + 'wrong one',
  )
  const hint = /HINT = '((?:[^']|'')*)'/.exec(refusal)
  assert.ok(hint, 'the refusal before BEGIN no longer carries a HINT at all')
  const remedy = hint[1]
  assert.ok(remedy.length > 600, `the HINT is ${remedy.length} characters, which is not the remedy this reads`)

  // AND THE LITERAL IS THE WHOLE VALUE — NO CONTINUATION, NO CONCATENATION (r42 MEDIUM 2, measured by
  // the review). The prefix list above refuses four ways of OPENING a different kind of literal; it says
  // nothing about a SECOND literal after the first. Adjacent-literal continuation (`'…'` newline `'…'`),
  // `|| '…'` and `|| $d$…$d$` all leave `HINT = ` occurring once and this regex capturing only the FIRST
  // literal — so `remedy` stayed byte-identical while the server printed something else. The review
  // appended " AND IF THAT IS TOO SLOW, JUST LET THE DRAIN SETTLE THEM." that way and every step check
  // below certified it green: the exact instruction round 37 exists to forbid.
  //
  // ONE RULE INSTEAD OF A LIST OF FORMS: the literal's closing quote must be IMMEDIATELY followed by `;`.
  // That refuses every continuation and every concatenation at once, whatever it is spelled with.
  const afterLiteral = refusal.slice(hint.index + hint[0].length)
  assert.ok(
    afterLiteral.startsWith(';'),
    'the HINT literal is not the whole of the HINT: its closing quote is followed by '
    + `${JSON.stringify(afterLiteral.slice(0, 40))} rather than \';\'. A second adjacent literal, a `
    + '`|| \'…\'` or a `|| $d$…$d$` is concatenated by the server but INVISIBLE to the reader below, which '
    + 'captures only the first literal — so every step check would certify text the operator never sees '
    + '(r42 MEDIUM 2). Keep the remedy one literal ending `\';`',
  )

  // AND THE LITERAL HAS ITS LINE TO ITSELF. The HINT is a very long line of prose, and a payload put after
  // its closing `';` on that same line (`'; END IF; END $$; CREATE TABLE ...; SELECT $$;`) leaves `remedy`
  // byte-identical and lands where a reader of the diff is least likely to see it. With the pin resynced,
  // nothing else here refuses it. So the `;` must end the line, the block's `END IF;` must be the next
  // one, and nothing but indentation may precede `HINT`.
  assert.ok(
    /^;\n[ \t]*END IF;\n/.test(afterLiteral),
    'the HINT literal\'s closing `\';` must end its line, with `END IF;` on the next: what follows the '
    + `literal is ${JSON.stringify(afterLiteral.slice(0, 80))}`,
  )
  assert.match(
    refusal.slice(0, hint.index), /\n[ \t]*$/,
    'the HINT assignment must start its own line, so nothing runs on the same line as the remedy',
  )

  // r42 LOW 7: the backslash ban stays — with standard_conforming_strings off it decides where the
  // literal ENDS, which is the round-39 defect in one character. The `$` ban is GONE: it was there to
  // refuse a dollar-quoted body, which the `HINT = $` prefix above already refuses at the opening, and
  // it cost legitimate operator prose (`(cost: $0)` in the HINT was red).
  assert.ok(
    !remedy.includes('\\'),
    'the HINT contains a backslash, which the plain-literal model above does not account for: with '
    + 'standard_conforming_strings off it escapes the next byte and moves where the literal ends',
  )

  // (1) THE DANGEROUS INSTRUCTION IS NOT GIVEN. Written as a COUNT and not as an absence, because the
  // HINT now names the old advice in order to forbid it: "do not let the drain settle them". A bare
  // `doesNotMatch` on that phrase fails on the very sentence that corrects it, which is the shape this
  // branch has spent rounds removing in the other direction. So: every occurrence OF THAT EXACT PHRASE
  // must be the negated one, with no proximity window to be vacuous about. This is a check on one
  // spelling (r38): a paraphrase of the old advice ("leave these rows for the drain to clear") is not
  // matched. What holds the HINT to the safe remedy is the ordered, numbered-step check in (3).
  const mentionsTheOldAdvice = [...remedy.matchAll(/let the drain settle/gi)].length
  const forbidsIt = [...remedy.matchAll(/do not let the drain settle/gi)].length
  assert.ok(
    mentionsTheOldAdvice > 0,
    'the HINT does not mention letting the drain settle these claims at all. It is named here ON PURPOSE '
    + 'and forbidden: it was this HINT\'s own first remedy for many rounds, and a reader who is not told '
    + 'it was wrong is the reader who puts it back (r37, Codex r36 HIGH 1)',
  )
  assert.equal(
    forbidsIt,
    mentionsTheOldAdvice,
    `the HINT mentions letting the drain settle these claims ${mentionsTheOldAdvice} time(s) and only `
    + `${forbidsIt} of those is negated, so at least one of them READS AS AN INSTRUCTION. Before this `
    + 'migration succeeds the only drain is the UNFENCED one, so waiting makes every one of these rows '
    + 'eligible for reclaim and it re-sends each of them — the duplicate this refusal exists to avoid',
  )
  // AND THE PARENTHETICAL THAT CARRIED THE CONCEPTUAL ERROR IS GONE OUTRIGHT. "(it does so within its
  // stale window)" is the claim that waiting SETTLES the rows; there is no negated form of it in this
  // HINT, so this one is a plain absence.
  assert.doesNotMatch(
    remedy,
    /it does so within its stale window|once (?:they|these rows) (?:go|are) stale, the drain/,
    'the HINT still says the drain settles these claims within its stale window. It does not settle them '
    + 'at all: the window is an eligibility threshold, and crossing it is what lets the UNFENCED drain '
    + 're-send them (r37, Codex r36 HIGH 1)',
  )

  // (2) AND IT SAYS WHY WAITING IS NOT THE ANSWER, in the words the finding used, so the next editor
  // meets the distinction rather than rediscovering it.
  assert.match(
    remedy,
    /ELIGIBILITY THRESHOLD, NOT A SETTLEMENT DEADLINE/,
    'the HINT no longer distinguishes the stale window as an eligibility threshold from a settlement '
    + 'deadline, which is the conceptual error the old remedy rested on',
  )
  assert.match(
    remedy,
    /UNFENCED/,
    'the HINT no longer tells the operator that the drain they are being warned about is the UNFENCED '
    + 'one — which is the whole reason the old advice was unsafe BEFORE this migration and would be '
    + 'harmless after it',
  )

  // (3) ALL FIVE STEPS ARE THERE, NUMBERED, EXACTLY ONCE EACH, AND IN ORDER (r38, Codex r37 HIGH). r37
  // pinned only the first three and the `--rolled-back` token, so deleting "deploy again" and "RE-ENABLE
  // THE DRAIN", or moving the re-enable ahead of the redeploy, passed — and re-enabling the drain before
  // the fenced code is deployed is the unfenced reclaim this whole refusal exists to prevent. So:
  //   * the numbered markers in the HINT are exactly (1)..(5), so no step is dropped and no extra
  //     numbered step can be slipped in between;
  //   * each step's opening text, the words an operator acts on, appears exactly once;
  //   * they appear in that order, and the re-enable follows the redeploy strictly.
  // WHAT THIS DOES NOT REACH: an UNNUMBERED instruction inside one step's prose ("... and turn the cron
  // back on") is not a marker and is not caught. The step texts are pinned by exact wording, so a
  // rewording of a step fails here rather than escaping.
  const STEPS = [
    { marker: '(1)', text: '(1) STOP THE DRAIN.', why: 'stopping the drain is the only action that stops a reclaim before the fence exists' },
    { marker: '(2)', text: '(2) DECIDE EACH ROW OUT OF BAND.', why: 'the database cannot answer "did this message go out"' },
    { marker: '(3)', text: '(3) SETTLE THEM BY HAND, with the drain still stopped', why: 'the rows must be settled while nothing can reclaim them' },
    { marker: '(4)', text: '(4) Mark this migration rolled back (prisma migrate resolve --rolled-back 20260910120000_email_outbox_claim_fence) and deploy again.', why: 'the fence only exists once this migration is deployed' },
    { marker: '(5)', text: '(5) RE-ENABLE THE DRAIN, which is fenced from this migration onwards.', why: 'the drain may run again only once it is the fenced one' },
  ] as const
  const markers = [...remedy.matchAll(/\((\d)\) [A-Z]/g)].map((match) => `(${match[1]})`)
  assert.deepEqual(
    markers,
    STEPS.map((step) => step.marker),
    `the HINT's numbered steps are ${JSON.stringify(markers)}, not (1)..(5) in order — a step was dropped, `
    + 'duplicated, reordered or added',
  )
  const positions = STEPS.map((step) => {
    const occurrences = remedy.split(step.text).length - 1
    assert.equal(occurrences, 1, `the HINT carries step ${step.marker} ${occurrences} time(s), not once `
      + `(${JSON.stringify(step.text)}): ${step.why}`)
    return remedy.indexOf(step.text)
  })
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(
      positions[index - 1] < positions[index],
      `the HINT's step ${STEPS[index - 1].marker} comes after ${STEPS[index].marker} (${positions[index - 1]} > `
      + `${positions[index]}). The order is the remedy: stop, decide, settle, redeploy, and only then re-enable `
      + '— a drain re-enabled before the fenced migration is deployed is the UNFENCED drain again',
    )
  }
  const redeploy = remedy.indexOf('and deploy again.')
  const reEnable = remedy.indexOf('RE-ENABLE THE DRAIN')
  assert.ok(
    redeploy > 0 && reEnable > redeploy,
    `re-enabling the drain (${reEnable}) does not follow the redeploy (${redeploy}) strictly`,
  )

  // (4) AND IT NAMES THE THING TO STOP. "Stop the drain" is not actionable unless the operator is told
  // which job that is.
  assert.match(
    remedy,
    /\/api\/cron\/email-outbox/,
    'the HINT says to stop the drain without naming the job — /api/cron/email-outbox is the row in '
    + 'help-docs/settings.md that runs it',
  )
  assert.match(
    remedy,
    /processPendingEmailOutbox is the only writer that claims email_outbox rows/,
    'the HINT no longer states WHY stopping that one job is sufficient. If something else claimed these '
    + 'rows, stopping the cron would not make the hand-settlement safe, and an operator cannot verify '
    + 'that from the HINT unless it is said',
  )
})

// ---------------------------------------------------------------------------
// ROUND 20 (Codex MEDIUM) — "DID THIS WORKER TOUCH THE SMTP SOCKET" IS DERIVED, NOT DECLARED.
//
// Round 18 made that fact its own counter and fixed the ONE site that was stating it wrongly: the
// suppression branch. Round 19 found the second reader of the same rule. The `try` opens BEFORE
// `prepareQueuedEmail` and before the attachment decode, so a failure in either — on a row another
// worker had meanwhile reclaimed — reached `recordConflict(..., true)` and told an operator that a
// DUPLICATE DELIVERY was likely, from a worker that had never opened a socket.
//
// The fix is not a third boolean at a third site. The answer now comes off the wrapper that invokes
// the sender (`openRowProgress`), so it cannot be out of step with the send: there is no boolean for
// a future branch to get wrong, and the raw sender has exactly one caller. These tests drive the two
// paths that were wrong, the path that was right (so the counters still disagree), and the structure
// that makes the fact underivable any other way.
// ---------------------------------------------------------------------------

test('r20: a claim lost while PREPARING is not reported as a possible duplicate', async () => {
  const { client, rows } = await makeClient([makeRow()])
  let sends = 0

  const workerA = await drain({
    client,
    now: () => T0,
    logActivity: noLog,
    async prepareQueuedEmail() {
      // Worker B reclaims while A is still building the message — before any socket exists.
      rows[0].lockedBy = 'another-worker'
      throw new Error('the invoice PDF could not be rendered')
    },
    async sendEmail() {
      sends += 1
      return { success: true }
    },
  })

  // THE PRECONDITION, or the counters below would be right for the wrong reason.
  assert.equal(sends, 0, 'the sender must NOT have been called on this path, or this proves nothing')
  assert.equal(workerA.processed, 1, 'worker A must have claimed the row, or no conflict can arise')
  assert.equal(rows[0].lockedBy, 'another-worker', "the row must belong to worker B when A's write lands")

  assert.equal(
    workerA.conflicted,
    0,
    'a claim lost while PREPARING was reported as a possible duplicate delivery by a worker that sent nothing',
  )
  assert.equal(workerA.conflictedWithoutSend, 1, "worker A's lost claim is still recorded, not silent")
})

test('r20: a claim lost while DECODING ATTACHMENTS is not reported as a possible duplicate', async () => {
  // The second statement inside the same `try`, and the second reader of the same rule. The row
  // carries an attachments value that is not an array, so the decode throws where the send would
  // otherwise have been called.
  const { client, rows } = await makeClient([
    makeRow({ attachments: { notAnArray: true } as unknown as EmailOutboxRow['attachments'] }),
  ])
  let sends = 0

  const workerA = await drain({
    client,
    now: () => T0,
    logActivity: noLog,
    async prepareQueuedEmail() {
      rows[0].lockedBy = 'another-worker'
      return null
    },
    async sendEmail() {
      sends += 1
      return { success: true }
    },
  })

  assert.equal(sends, 0, 'the decode must have thrown before the sender, or this proves nothing')
  assert.equal(workerA.conflicted, 0, 'a claim lost while decoding attachments implies no duplicate delivery')
  assert.equal(workerA.conflictedWithoutSend, 1)
})

test('r20: a claim lost by a THROW OUT OF THE SENDER is still reported as a possible duplicate', async () => {
  // NON-VACUITY for the two above: the same `catch`, entered from the other side. The worker really
  // was on the socket, so this one must still count as `conflicted` — if the fix had simply flipped
  // the catch to `false`, this fails.
  const { client, rows } = await makeClient([makeRow()])
  let sends = 0

  const workerA = await drain({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      sends += 1
      rows[0].lockedBy = 'another-worker'
      throw new Error('the connection died mid-DATA')
    },
  })

  assert.equal(sends, 1, 'the sender must have been entered, or this proves nothing')
  assert.equal(workerA.conflicted, 1, 'a claim lost AFTER the socket was touched is the one that makes a duplicate possible')
  assert.equal(workerA.conflictedWithoutSend, 0)
})

test('r20: the injected sender has exactly one caller, and every conflict reads its answer off that gate', () => {
  // The structural half. The two tests above are about behaviour on two paths; this is about there
  // being no third path that can answer the question differently, which is what made round 18's fix
  // survivable-but-incomplete.
  const source = readFileSync(fileURLToPath(new URL('../lib/email-outbox.ts', import.meta.url)), 'utf8')

  const senderCalls = [...source.matchAll(/\bsendOverSmtp\(/g)]
  assert.equal(
    senderCalls.length,
    1,
    `the injected sender is called ${senderCalls.length} times; exactly one call — the one inside `
    + '`openRowProgress` that flips `sendEntered` — is what keeps the reported fact tied to the send',
  )
  assert.match(
    source,
    /sendEntered = true\n\s*let answer[^\n]*\n\s*try \{\n\s*answer = await sendOverSmtp\(\.\.\.args\)/,
    'the flag is no longer set by the wrapper that performs the send',
  )

  // No call site declares the answer any more: every one passes the gate.
  const conflictCalls = [...source.matchAll(/recordConflict\(claim, (.+?), (\w+)\)/g)]
  // Five: the four settlement paths, and the RECIPIENT REFUSAL (erasure), which is a fenced terminal write like the others.
  assert.equal(conflictCalls.length, 5, `expected the five settlement paths; found ${conflictCalls.length}`)
  for (const call of conflictCalls) {
    assert.equal(
      call[2],
      'smtp',
      `recordConflict is told '${call[2]}' at the ${call[1]} path instead of being handed the row's gate`,
    )
  }
  assert.deepEqual(
    conflictCalls.map((call) => call[1]),
    [
      "'a suppression check'",
      // The erasure's recipient refusal: a fenced terminal write made BEFORE the sender is entered.
      "'a recipient refusal'",
      "'a successful send'",
      "'a failed send'",
      // The catch's PHRASE is derived from the same progress record, because this `try` covers the
      // preparation and the attachment decode BEFORE the sender and the suppression and settlement
      // writes AFTER it — so an operator never reads "a thrown send" about a worker that threw
      // before reaching one, nor about a DATABASE that threw once the send had finished (r22).
      'smtp.thrownPhase',
    ],
    'the paths that reach recordConflict have changed — re-read which of them can have touched the socket',
  )
})

// ---------------------------------------------------------------------------
// ROUND 22 (Codex LOW) — THE `catch` NAMES WHAT ACTUALLY THREW, INCLUDING THE WRITES THAT RUN
// AFTER THE SENDER HAS RETURNED.
//
// This is the THIRD consecutive round to find a mislabel on this one path. Round 19 found that the
// `try` opens before `prepareQueuedEmail`, so a preparation failure was reported as a thrown send.
// Round 21 found the other end of the same `try`: the SUPPRESSION UPSERT and the TERMINAL
// SETTLEMENT WRITE both run AFTER the sender has returned, and when one of THEM throws, the log
// said "a thrown send" about a worker whose send had completed. It was the DATABASE that threw, and
// an operator reading that goes looking for a mail transport that was never the problem.
//
// THE FIX IS NOT A FOURTH BRANCH. `openRowProgress` records how far the row got, and `thrownPhase`
// enumerates every outcome this `try` can hand the `catch` — before the sender, out of the sender,
// out of the suppression upsert, out of the settlement write (split by what the sender answered),
// and a residual arm for a statement nobody has added yet. These tests assert the PHRASE that is
// LOGGED, not the counters: the counters were already right, and a test that only reads them cannot
// tell a truthful label from the one this round is removing.
// ---------------------------------------------------------------------------

/** Run a drain with `console.error` captured, so the phrase an operator would read is assertable. */
async function drainCapturingLog(harness: EmailOutboxHarness): Promise<{
  result: Awaited<ReturnType<typeof drain>>
  logged: string[]
}> {
  const logged: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(' '))
  }
  try {
    return { result: await drain(harness), logged }
  } finally {
    console.error = original
  }
}

test('r22: a POST-SEND SUPPRESSION WRITE that throws is not reported as a thrown send', async () => {
  // The sender RETURNED — with an invalid-recipient failure — and it was the `emailSuppression`
  // upsert that threw. Under the old phrase this row's conflict read "after a thrown send".
  let sends = 0
  const { client, rows } = await makeClient([makeRow()], {
    throwOnFirstSuppressionUpsert: () => {
      // Another worker takes the row in the same instant, so the catch's own settlement is refused
      // and `recordConflict` is reached at all.
      rows[0].lockedBy = 'another-worker'
    },
  })

  const { result, logged } = await drainCapturingLog({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      sends += 1
      return { success: false, invalidRecipient: true, error: '550 5.1.1 unknown mailbox' }
    },
  })

  // PRECONDITIONS, or the assertion below would be right for the wrong reason.
  assert.equal(sends, 1, 'the sender must have RETURNED, or this is not the case under test')
  assert.equal(result.processed, 1, 'the row must have been claimed, or no conflict can arise')
  assert.equal(result.conflicted, 1, 'the terminal write must have been REFUSED, or nothing is logged')

  const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(conflict, `no conflict was logged; captured: ${JSON.stringify(logged)}`)
  assert.match(
    conflict,
    /after a thrown suppression write, after the sender had returned an invalid-recipient failure/,
    'the post-send suppression failure is still described as something other than what threw',
  )
  assert.doesNotMatch(
    conflict,
    /after a thrown send/,
    'the sender RETURNED on this path; calling it a thrown send sends an operator after the wrong system',
  )
})

test('r22: a SETTLEMENT WRITE that throws after a DELIVERED email says so', async () => {
  let sends = 0
  const { client, rows } = await makeClient([makeRow()], {
    throwOnFirstTerminalWrite: () => {
      rows[0].lockedBy = 'another-worker'
    },
  })

  const { result, logged } = await drainCapturingLog({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      sends += 1
      return { success: true }
    },
  })

  assert.equal(sends, 1, 'the sender must have returned a DELIVERED answer, or this proves nothing')
  assert.equal(result.processed, 1)
  assert.equal(result.conflicted, 1, 'a worker that delivered and then lost the row still makes a duplicate possible')

  const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(conflict, `no conflict was logged; captured: ${JSON.stringify(logged)}`)
  assert.match(
    conflict,
    /after a thrown settlement write, after the sender had reported the email DELIVERED/,
    'a database failure on a DELIVERED row is described as a mail failure',
  )
  assert.doesNotMatch(conflict, /after a thrown send/)
})

test('r22: a SETTLEMENT WRITE that throws after a FAILED send is a different incident, and says so', async () => {
  // NON-VACUITY for the test above: the same statement, the same throw, a different answer from the
  // sender — so a phrase that ignored `delivered` would make these two indistinguishable.
  let sends = 0
  const { client, rows } = await makeClient([makeRow()], {
    throwOnFirstTerminalWrite: () => {
      rows[0].lockedBy = 'another-worker'
    },
  })

  const { result, logged } = await drainCapturingLog({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      sends += 1
      return { success: false, error: '451 4.3.0 try again later' }
    },
  })

  assert.equal(sends, 1)
  assert.equal(result.conflicted, 1)

  const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(conflict, `no conflict was logged; captured: ${JSON.stringify(logged)}`)
  assert.match(
    conflict,
    /after a thrown settlement write, after the sender had reported a delivery failure/,
    'a settlement failure after an UNDELIVERED send is reported as though the email had gone out',
  )
})

test('r22: the two pre-existing arms keep their own phrases, so the enumeration did not collapse', async () => {
  // Rounds 19 and 20 fixed these two. They are asserted HERE on the PHRASE — the earlier tests read
  // only the counters, which are identical whatever the phrase says — so a future `thrownPhase` that
  // answers one arm for all four fails rather than passes.
  const beforeTheSend = await makeClient([makeRow()])
  const before = await drainCapturingLog({
    client: beforeTheSend.client,
    now: () => T0,
    logActivity: noLog,
    async prepareQueuedEmail() {
      beforeTheSend.rows[0].lockedBy = 'another-worker'
      throw new Error('the invoice PDF could not be rendered')
    },
    async sendEmail() {
      throw new Error('the sender must not be reached on this path')
    },
  })
  const beforeLine = before.logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(beforeLine, `no conflict was logged; captured: ${JSON.stringify(before.logged)}`)
  assert.match(beforeLine, /after a throw before the send/)
  assert.equal(before.result.conflictedWithoutSend, 1)

  const outOfTheSender = await makeClient([makeRow()])
  const thrown = await drainCapturingLog({
    client: outOfTheSender.client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      outOfTheSender.rows[0].lockedBy = 'another-worker'
      throw new Error('the connection died mid-DATA')
    },
  })
  const thrownLine = thrown.logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(thrownLine, `no conflict was logged; captured: ${JSON.stringify(thrown.logged)}`)
  assert.match(thrownLine, /after a thrown send/)
  assert.equal(thrown.result.conflicted, 1)
})

test('r22: `thrownPhase` enumerates the try, and every arm is distinct', () => {
  // The structural half: five arms, five different phrases, and the residual arm present rather
  // than the next statement inheriting arm 2's wording. A round that adds a sixth outcome without
  // an arm for it leaves the residual phrase in an operator's log, which is honest; a round that
  // deletes an arm fails here.
  const source = readFileSync(fileURLToPath(new URL('../lib/email-outbox.ts', import.meta.url)), 'utf8')
  // EXACTLY ONE region, asserted (round 33): `.exec` takes the FIRST match, so a second
  // `thrownPhase` getter added anywhere below would leave this walk reading the wrong one and
  // reporting on a list nobody ships.
  assert.equal(
    [...source.matchAll(/get thrownPhase\(\): string \{/g)].length,
    1,
    'lib/email-outbox.ts declares more than one `thrownPhase` getter, so the enumeration below is '
    + 'reading whichever comes first rather than the one the drain uses',
  )
  const phase = /get thrownPhase\(\): string \{([\s\S]*?)\n      \},/.exec(source)
  assert.ok(phase, 'lib/email-outbox.ts no longer derives the catch phrase in one place')

  const phrases = [...phase[1].matchAll(/'(a [^']+)'/g)].map((match) => match[1])
  assert.deepEqual(
    phrases,
    [
      // r30 MOVED TWO STATEMENTS INSIDE THE `try` (Codex r29 MEDIUM 1), so the enumeration grew by
      // two arms rather than letting a suppression-lookup failure borrow arm 3's wording.
      'a thrown suppression LOOKUP, before any send',
      'a thrown settlement write for a SUPPRESSED recipient, before any send',
      'a throw before the send',
      'a thrown send',
      'a thrown suppression write, after the sender had returned an invalid-recipient failure',
      'a thrown settlement write, after the sender had reported the email DELIVERED',
      'a thrown settlement write, after the sender had reported a delivery failure',
      'a throw after the sender had returned, outside any write this drain names',
    ],
    'the outcomes the catch can distinguish have changed — re-read which statements the `try` covers',
  )
  assert.equal(new Set(phrases).size, phrases.length, 'two outcomes share a phrase, so they are not distinguishable')

  // AND THE KNOWN POST-SEND WRITES INSIDE THE `try` GO THROUGH A WRAPPER — COUNTED: three settlement
  // writes and one suppression write. A write added WITHOUT the wrapper would land in the residual arm
  // (honest, but less useful), and it is NOT detected by these counts, which only notice a wrapped call
  // disappearing or being added (r38 narrowed "every post-send write").
  assert.equal(
    [...source.matchAll(/smtp\.settlementWrite\(/g)].length,
    5,
    'the settlement writes inside the `try` are no longer all routed through the progress record '
    + '(r30 brought the SUPPRESSED-recipient settlement inside the fenced region, which makes three; the erasure RECIPIENT REFUSAL is the fourth; the production invalid-recipient write under the order lock is the fifth)',
  )
  assert.equal(
    [...source.matchAll(/smtp\.suppressionWrite\(/g)].length,
    1,
    'the suppression upsert inside the `try` is no longer routed through the progress record',
  )
  assert.equal(
    [...source.matchAll(/smtp\.suppressionLookup\(/g)].length,
    1,
    'the suppression LOOKUP inside the `try` is no longer routed through the progress record, so a '
    + 'lookup that throws cannot be told apart from a preparation that threw after it returned (r30)',
  )
  // AND THE LOOKUP IS INSIDE THE `try` AT ALL — the whole of r29 MEDIUM 1. A lookup before it
  // escapes the fenced region, and this is the cheapest statement of that: the only
  // `emailSuppression.findUnique` in the drain is the one the progress record wraps.
  assert.equal(
    [...source.matchAll(/client\.emailSuppression\.findUnique\(/g)].length,
    1,
    'the drain reads emailSuppression.findUnique somewhere other than inside the fenced lookup',
  )
})

test('r22: the SENTENCE around the phrase is true on the post-send arms too, not just the phrase', async () => {
  // THE HALF THE PHRASE FIX LEFT STANDING. `recordConflict` prints `${phase}` inside a fixed
  // sentence, and that sentence said the claim "was reclaimed by another worker while this one was
  // ON THE SMTP SOCKET". That was written when the only `attempted` outcomes were a send that
  // returned and a send that threw. The two arms this round added — a suppression upsert and a
  // settlement write that throw once the sender HAS RETURNED — lose the claim while this worker is
  // in a DATABASE call, so the sentence contradicted the phrase printed two words earlier in the
  // same line: "…after a thrown settlement write, after the sender had reported the email
  // DELIVERED — the claim … was reclaimed while this one was on the SMTP socket".
  //
  // An operator reads ONE line, not a phrase. Fixing the phrase and leaving the sentence is the
  // same defect this path has now produced four rounds running: one rule, several readers, one of
  // them fixed. So the clause states what is true on ALL FOUR `attempted` outcomes — the sender was
  // ENTERED — which is also exactly what the counter means.
  const onTheSocket: string[] = []

  for (const [why, options, sender] of [
    [
      'a suppression upsert that threw AFTER an invalid-recipient answer',
      { throwOnFirstSuppressionUpsert: true },
      async () => ({ success: false, invalidRecipient: true, error: '550 5.1.1 unknown mailbox' }),
    ],
    [
      'a settlement write that threw AFTER a DELIVERED answer',
      { throwOnFirstTerminalWrite: true },
      async () => ({ success: true }),
    ],
  ] as [string, { throwOnFirstSuppressionUpsert?: boolean; throwOnFirstTerminalWrite?: boolean }, () => Promise<{
    success: boolean
    invalidRecipient?: boolean
    error?: string
  }>][]) {
    const fixture = await makeClient([makeRow()], {
      throwOnFirstSuppressionUpsert: options.throwOnFirstSuppressionUpsert
        ? () => { fixture.rows[0].lockedBy = 'another-worker' }
        : undefined,
      throwOnFirstTerminalWrite: options.throwOnFirstTerminalWrite
        ? () => { fixture.rows[0].lockedBy = 'another-worker' }
        : undefined,
    })

    const { result, logged } = await drainCapturingLog({
      client: fixture.client,
      now: () => T0,
      prepareQueuedEmail: noPrepare,
      logActivity: noLog,
      sendEmail: sender,
    })

    // PRECONDITION: this really is a post-send refusal, or the assertions below prove nothing.
    assert.equal(result.conflicted, 1, `${why}: the terminal write was not refused, so nothing was logged`)

    const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
    assert.ok(conflict, `${why}: no conflict was logged; captured: ${JSON.stringify(logged)}`)
    if (/on the SMTP socket/.test(conflict)) onTheSocket.push(`${why}: ${conflict}`)
    assert.match(
      conflict,
      /was reclaimed by another worker after this one had ENTERED the sender/,
      `${why}: the sentence no longer states the claim that is true on every \`attempted\` outcome`,
    )
  }

  assert.deepEqual(
    onTheSocket,
    [],
    'a conflict whose THROW came from a database call after the sender returned still tells an operator '
    + 'the worker was on the SMTP socket, which sends them after a mail transport that was never involved',
  )

  // NON-VACUITY, BOTH WAYS. The clause is not simply absent everywhere: the genuinely-on-the-socket
  // path still reports a possible duplicate, and the no-send path still reports the opposite — so
  // this test cannot pass merely because the clause was deleted from every path (it can still pass a
  // reworded sentence that keeps the matched phrases; r38 narrowed "lost its meaning").
  const thrownSend = await makeClient([makeRow()])
  const thrown = await drainCapturingLog({
    client: thrownSend.client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      thrownSend.rows[0].lockedBy = 'another-worker'
      throw new Error('the connection died mid-DATA')
    },
  })
  const thrownLine = thrown.logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(thrownLine, 'no conflict was logged for a thrown send')
  assert.match(thrownLine, /after a thrown send/)
  assert.match(thrownLine, /was reclaimed by another worker after this one had ENTERED the sender/)
  assert.match(thrownLine, /A duplicate delivery is possible/)

  const beforeTheSend = await makeClient([makeRow()])
  const before = await drainCapturingLog({
    client: beforeTheSend.client,
    now: () => T0,
    logActivity: noLog,
    async prepareQueuedEmail() {
      beforeTheSend.rows[0].lockedBy = 'another-worker'
      throw new Error('the invoice PDF could not be rendered')
    },
    async sendEmail() {
      throw new Error('the sender must not be reached on this path')
    },
  })
  const beforeLine = before.logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(beforeLine, 'no conflict was logged for a throw before the send')
  assert.match(beforeLine, /BEFORE this one attempted any send/)
  assert.match(beforeLine, /THIS WORKER DELIVERED NOTHING/)
})

// ---------------------------------------------------------------------------
// ROUND 30 (Codex r29 MEDIUM 1) — THE SUPPRESSION LOOKUP IS INSIDE THE FENCED REGION.
//
// r28 moved that lookup AFTER the claim, which fixed an unfenced write, and left it OUTSIDE the
// `try`. A transient database rejection there therefore escaped `processPendingEmailOutbox`
// altogether: the claimed row sat PROCESSING until stale reclamation, EVERY LATER ROW IN THE BATCH
// was skipped, and the `email_outbox_processed` activity record — written after the loop — never
// happened, so the run left no record of what it had already done.
//
// The fix is not a new mechanism. Inside the `try`, the machinery that already exists answers all
// three: the `catch` settles the row under its own claim, the loop continues, and the activity
// record is written.
// ---------------------------------------------------------------------------

test('r30: a suppression lookup that FAILS settles its own row and the batch carries on', async () => {
  const activity: { action: string; metadata: unknown }[] = []
  const delivered: string[] = []
  const { client, rows } = await makeClient(
    [makeRow({ id: 'email-1' }), makeRow({ id: 'email-2', referenceId: 'order-2' })],
    { throwOnFirstSuppressionLookup: () => {} },
  )

  const result = await drain({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    async logActivity(entry: { action: string; metadata?: unknown }) {
      activity.push({ action: entry.action, metadata: entry.metadata })
    },
    async sendEmail(message: { to: string }) {
      delivered.push(message.to)
      return { success: true }
    },
  } as unknown as EmailOutboxHarness)

  // (1) THE DRAIN RETURNED. Before r30 this call REJECTED, and everything below was unreachable.
  assert.deepEqual(
    result,
    {
    processed: 2,
    sent: 1,
    failed: 1,
    parked: 0,
    conflicted: 0,
    conflictedWithoutSend: 0,
    unresolvedAfterSend: 0,
    unresolvedWithoutSend: 0,
  },
    'the batch did not survive a failed suppression lookup',
  )

  // (2) THE ROW WHOSE LOOKUP FAILED IS SETTLED UNDER ITS OWN CLAIM — not left PROCESSING for the
  // stale sweep to find `EMAIL_CLAIM_STALE_MS` (fifteen minutes, lib/email-outbox.ts) later.
  const failedRow = rows.find((row) => row.id === 'email-1')
  assert.ok(failedRow, 'the row vanished')
  assert.equal(failedRow.status, 'PENDING', 'the row was left PROCESSING by an escaping rejection')
  assert.equal(failedRow.attempts, 1, 'the failed attempt was not counted')
  assert.equal(failedRow.lockedBy, null, 'the claim was not released')
  assert.equal(failedRow.processingStartedAt, null)
  assert.match(
    String((failedRow as unknown as Record<string, unknown>).lastError),
    /the suppression lookup could not reach the database/,
  )
  assert.equal(
    failedRow.availableAt.getTime(),
    T0.getTime() + 60_000,
    'the row was not re-armed with the ordinary backoff',
  )

  // (3) AND THE REST OF THE BATCH RAN. This is the part the escaping rejection silently cancelled.
  const nextRow = rows.find((row) => row.id === 'email-2')
  assert.equal(nextRow?.status, 'SENT', 'a later row in the batch was skipped')
  assert.deepEqual(delivered, ['customer@example.test'])

  // (4) AND THE RUN IS ON THE RECORD. The activity write is after the loop, so an escaping rejection
  // took it with it.
  assert.deepEqual(
    activity.map((entry) => entry.action),
    ['email_outbox_processed'],
    'the processing activity record was bypassed',
  )
  assert.deepEqual(activity[0].metadata, result)
})

test('r30: a suppression lookup failure that ALSO loses the claim is named for what threw', async () => {
  // The same relocation, on the contended path: the lookup throws AND another worker takes the row
  // in the same instant, so the `catch`'s settlement is refused and `recordConflict` is reached.
  // The phrase must name the LOOKUP — not "a throw before the send", which is true but says nothing,
  // and certainly not a thrown send.
  const fixture = await makeClient([makeRow()], {
    throwOnFirstSuppressionLookup: () => {
      fixture.rows[0].lockedBy = 'another-worker'
    },
  })

  const { result, logged } = await drainCapturingLog({
    client: fixture.client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      throw new Error('the sender must not be reached on this path')
    },
  })

  assert.equal(result.processed, 1, 'the row must have been claimed, or no conflict can arise')
  assert.equal(result.conflictedWithoutSend, 1, 'a lookup failure that lost the claim sent nothing')
  assert.equal(result.conflicted, 0, 'no send was attempted, so no duplicate is implied')

  const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(conflict, `no conflict was logged; captured: ${JSON.stringify(logged)}`)
  assert.match(conflict, /after a thrown suppression LOOKUP, before any send/)
  assert.doesNotMatch(conflict, /after a thrown send/)
  assert.match(conflict, /THIS WORKER DELIVERED NOTHING/)
})

// ---------------------------------------------------------------------------
// ROUND 30 (Codex r29 MEDIUM 2) — A ZERO-ROW CAS IS NOT EVIDENCE OF A RIVAL.
//
// Every conflict test above reclaims the row from another worker and then measures the sentence. That
// is one cause of a zero-row terminal write. THE OTHER: this worker's own settlement write COMMITS
// and its answer is lost. The commit cleared `lockedBy`, so the `catch`'s CAS matches nothing — and
// the old sentence read that zero as "reclaimed by another worker … a duplicate delivery is likely"
// when no other worker had ever touched the row. The row's own state tells the two apart, so the
// telemetry asks it.
// ---------------------------------------------------------------------------

test('r30: a terminal write that COMMITS and loses its answer is not reported as a reclaim', async () => {
  let sends = 0
  const { client, rows, updateManyCalls } = await makeClient([makeRow()], {
    // NO RIVAL ANYWHERE IN THIS TEST. The only thing that happens to the row is this worker's own
    // write landing.
    commitThenThrowOnFirstTerminalWrite: () => {},
  })

  const { result, logged } = await drainCapturingLog({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      sends += 1
      return { success: true }
    },
  })

  // PRECONDITIONS. Without these the assertions below could be right for the wrong reason: the
  // sender ran, the FIRST terminal write matched the row, and the SECOND (the catch's) matched none.
  assert.equal(sends, 1, 'the sender was not entered, so this is not the case under test')
  const terminal = updateManyCalls.filter((call) => call.data.status !== 'PROCESSING')
  assert.equal(terminal.length, 2, `expected the lost write and the catch's own; got ${terminal.length}`)
  assert.equal(terminal[0].count, 1, 'the write that was supposed to COMMIT matched no row')
  assert.equal(terminal[1].count, 0, "the catch's CAS matched a row, so the overclaim is not reachable")
  assert.equal(rows[0].status, 'SENT', 'the committed write did not land, so nothing was lost')
  assert.equal(rows[0].lockedBy, null)
  // ROUND 33 (Codex MEDIUM): AND THE NUMBER SAYS THE SAME AS THE SENTENCE. `conflicted` used to be
  // incremented here, so the telemetry reported a takeover and a probable duplicate on the very path
  // whose message refuses to assert either. The two counters are now split by the diagnosis
  // (`establishesAReclaim`), and BOTH halves are pinned: reintroducing the takeover count for this
  // outcome makes the first of these red, and dropping the count altogether makes the second red.
  assert.equal(result.conflicted, 0, 'a lost response was counted as another worker taking the row over')
  assert.equal(result.unresolvedAfterSend, 1, 'the refused terminal write was not counted at all')

  const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(conflict, `no conflict was logged; captured: ${JSON.stringify(logged)}`)

  // THE FINDING: no rival existed, so neither claim may be made.
  assert.doesNotMatch(
    conflict,
    /was reclaimed by another worker/,
    'a lost response was reported as another worker reclaiming the row, and no other worker existed',
  )
  assert.doesNotMatch(
    conflict,
    /A duplicate delivery is possible/,
    'a lost response was reported as a possible duplicate delivery, which sends an operator looking for '
    + 'a second copy of an email only one worker ever sent',
  )
  // AND WHAT IT SAYS INSTEAD names the cause it can actually establish.
  assert.match(conflict, /NO RECLAIM IS ESTABLISHED/)
  assert.match(conflict, /OWN terminal write was issued and never answered/)
  assert.match(conflict, /A lost response is not evidence of a rival/)
  assert.match(conflict, /after a thrown settlement write, after the sender had reported the email DELIVERED/)
})

test('r30: NON-VACUITY — the same lost write WITH a real rival still reports the reclaim', async () => {
  // The mirror of the test above, and the reason it cannot pass merely because the reclaim sentence
  // was deleted outright (r38 narrowed "lost its meaning"). Identical mechanics — the write commits
  // and its answer is lost — except that another
  // worker really does hold the row when the catch looks. The reclaim sentence must come back.
  const fixture = await makeClient([makeRow()], {
    commitThenThrowOnFirstTerminalWrite: () => {
      fixture.rows[0].lockedBy = 'another-worker'
    },
  })

  const { result, logged } = await drainCapturingLog({
    client: fixture.client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      return { success: true }
    },
  })

  // AND THE COUNTERS MOVE WITH THE SENTENCE (round 33). The two tests differ in ONE fact — whether a
  // rival holds the row — so if the counters did not differ too, `conflicted` would not be measuring
  // that fact, which is exactly what the MEDIUM said.
  assert.equal(result.conflicted, 1)
  assert.equal(result.unresolvedAfterSend, 0, 'an ESTABLISHED reclaim was filed as unattributable')
  const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(conflict, `no conflict was logged; captured: ${JSON.stringify(logged)}`)
  assert.match(conflict, /was reclaimed by another worker after this one had ENTERED the sender/)
  assert.match(conflict, /lockedBy another-worker/)
  assert.match(conflict, /A duplicate delivery is possible/)
  assert.doesNotMatch(conflict, /NO RECLAIM IS ESTABLISHED/)
})

// ---------------------------------------------------------------------------
// ROUND 33 (Codex MEDIUM) — THE COUNTERS ASSERTED A TAKEOVER THE DIAGNOSIS REFUSES TO ASSERT.
//
// r30 split `describeClaimLoss` into six readings and was careful that only two of them say another
// worker held the row. It left the COUNTERS alone and wrote that down as safe: "Neither counter
// asserts that a rival existed — that claim lives in the sentence." That was false, and the proof of
// it was already in this file — the r30 tests above show `conflicted === 1` with NO RIVAL ANYWHERE IN
// THE TEST, in their own words. `ProcessEmailOutboxResult` defines the count as another worker having
// reclaimed the row, help-docs/documents-email.md defines it as another run taking over, and the
// activity summary called it "fenced". So an operator was told a takeover and a probable duplicate had
// happened on four outcomes that establish neither.
//
// The fix is `establishesAReclaim`, and the tests below pin it from both ends.
// ---------------------------------------------------------------------------

test('r33: a row that is GONE when the claim is checked is not reported as a takeover', async () => {
  // The fourth non-establishing outcome, driven rather than argued (the other three are driven by the
  // r30 tests above, which now pin their counters too). The row vanishes between the terminal write
  // and the read-back, so the drain cannot say who settled it — and "I cannot say" is not "someone
  // else did".
  const fixture = await makeClient([makeRow()], {
    commitThenThrowOnFirstTerminalWrite: () => {
      fixture.rows.splice(0, fixture.rows.length)
    },
  })

  const { result, logged } = await drainCapturingLog({
    client: fixture.client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      return { success: true }
    },
  })

  assert.equal(result.processed, 1, 'the row was never claimed, so this is not the case under test')
  assert.equal(fixture.rows.length, 0, 'the row is still there, so the read-back did not hit the gone case')

  const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(conflict, `no conflict was logged; captured: ${JSON.stringify(logged)}`)
  assert.match(conflict, /the row is no longer there/, 'this drove some other diagnosis, not row-gone')

  assert.equal(result.conflicted, 0, 'a vanished row was counted as another worker taking it over')
  assert.equal(result.unresolvedAfterSend, 1, 'the refused terminal write was not counted at all')
})

test('r33: `establishesAReclaim` decides every ClaimLoss kind, and the switch cannot grow a default', () => {
  // WHY THIS IS READ OUT OF THE SOURCE. The behavioural tests drive four of the six kinds and could
  // drive the other two, and they would still not establish the property that matters: that a SEVENTH
  // kind cannot be added without somebody deciding which side it falls on. That property is carried by
  // the switch being exhaustive and having no `default`, which is a fact about the text.
  const source = readFileSync(fileURLToPath(new URL('../lib/email-outbox.ts', import.meta.url)), 'utf8')

  // (1) THE UNION, read off itself — not a list repeated here that could agree with a copy of itself.
  const union = /type ClaimLoss =\n([\s\S]*?)\n\n/.exec(source)
  assert.ok(union, 'lib/email-outbox.ts no longer declares a `ClaimLoss` union, so nothing below read it')
  const kinds = [...union[1].matchAll(/\{ kind: '([a-z-]+)'/g)].map((match) => match[1])
  assert.ok(kinds.length >= 6, `the walk found ${kinds.length} ClaimLoss kinds — it read nothing useful`)
  assert.equal(new Set(kinds).size, kinds.length, 'a ClaimLoss kind is declared twice')

  // (2) THE SWITCH, located as exactly one region so `.exec` cannot be reading a different one.
  assert.equal(
    [...source.matchAll(/const establishesAReclaim = /g)].length,
    1,
    '`establishesAReclaim` is declared more than once, so the body checked below may not be the one used',
  )
  const decision = /const establishesAReclaim = \(loss: ClaimLoss\): boolean => \{\n([\s\S]*?)\n  \}/.exec(source)
  assert.ok(decision, '`establishesAReclaim` no longer has the shape this guard reads')
  const body = decision[1]
  assert.doesNotMatch(
    body,
    /\bdefault:/,
    'the decision grew a `default:`, so a new ClaimLoss kind now gets an answer nobody chose — which is '
    + 'exactly how the counters came to assert a takeover for four outcomes that establish none',
  )

  // (3) EVERY KIND IS DECIDED, AND ON THE SIDE THE DIAGNOSIS SUPPORTS. Each `case` label is attributed
  // to the answer that FOLLOWS it, by walking the body in order — not by splitting on the first
  // `return true`, which silently mis-attributes a kind moved above one and reports the wrong reason.
  const decided = new Map<string, boolean>()
  let pending: string[] = []
  for (const token of body.matchAll(/case '([a-z-]+)':|return (true|false)/g)) {
    if (token[1] !== undefined) pending.push(token[1])
    else {
      assert.ok(pending.length > 0, `a \`return ${token[2]}\` in the decision follows no case label`)
      for (const kind of pending) decided.set(kind, token[2] === 'true')
      pending = []
    }
  }
  assert.equal(pending.length, 0, `these ClaimLoss kinds fall through to no answer: ${pending.join(', ')}`)
  const arms = (answer: boolean) => [...decided].filter(([, value]) => value === answer).map(([kind]) => kind)
  assert.deepEqual(
    arms(true),
    ['held-by-another', 'settled-by-another', 'parked-by-another'],
    'the outcomes counted as another worker holding or having held the claim have changed. Only three '
    + 'readings establish that: someone else\'s token is on the row, no token is and every write '
    + 'this worker issued came back, or the row is PARKED_SEND_CAP (a park is another worker\'s write)',
  )
  assert.deepEqual(
    [...decided.keys()].sort(),
    [...kinds].sort(),
    'a ClaimLoss kind is not decided by `establishesAReclaim`, or one is decided that the union no '
    + 'longer declares',
  )

  // (4) AND IT IS THE ONLY DECISION: one definition, one caller, so no branch can count a conflict
  // without going through it.
  assert.equal(
    [...source.matchAll(/establishesAReclaim\(/g)].length,
    1,
    '`establishesAReclaim` is called more than once (plus its own definition), so the two axes of the '
    + 'split are decided in more than one place',
  )
  for (const counter of ['conflicted', 'conflictedWithoutSend', 'unresolvedAfterSend', 'unresolvedWithoutSend']) {
    assert.equal(
      [...source.matchAll(new RegExp(`result\\.${counter}\\+\\+`, 'g'))].length,
      1,
      `result.${counter} is incremented in more than one place, so one of them can drift from the diagnosis`,
    )
  }
})

test('r33 LOW: the two places the docs describe pressing an email button agree', () => {
  // Codex r33 LOW. The "SMTP Sending" section said the buttons "send directly via SMTP" and the
  // "Email Queue" section immediately below said emails "are not sent from the button click" — two
  // mutually incompatible descriptions of ONE action, in adjoining sections. Both sections are located
  // and each is asked about the SAME claim, because the defect is not a wrong sentence but a
  // DISAGREEMENT, and only a guard that reads both sites can see one.
  const doc = readFileSync(fileURLToPath(new URL('../help-docs/documents-email.md', import.meta.url)), 'utf8')
  const sectionAfter = (heading: string) => {
    const from = doc.indexOf(heading)
    assert.notEqual(from, -1, `help-docs/documents-email.md no longer has a "${heading}" section`)
    const rest = doc.slice(from + heading.length)
    const to = rest.search(/\n#{2,3} /)
    const body = (to === -1 ? rest : rest.slice(0, to)).replace(/\s+/g, ' ').trim()
    assert.ok(body.length > 200, `"${heading}" is ${body.length} characters, which is not the section this reads`)
    return body
  }

  const smtp = sectionAfter('### SMTP Sending')
  const queue = sectionAfter('### The Email Queue')

  // THE QUEUE SECTION IS THE ONE THAT IS TRUE OF THE CODE (`queueEmail` writes a row; the cron sends).
  assert.match(queue, /not sent from the button click/, 'the queue section no longer states what the button does')

  // SO THE SMTP SECTION MAY NOT CONTRADICT IT. Asserted as an absence AT THAT SITE — the whole-file
  // version of this check is satisfied by the queue section's correct sentence, which is the whole
  // reason a reader could meet both claims.
  assert.doesNotMatch(
    smtp,
    /buttons[^.]*send directly via SMTP|buttons[^.]*sends? (?:the|an) [^.]*(?:directly|immediately)/i,
    'the SMTP section says the email buttons reach SMTP themselves, which the queue section below '
    + 'contradicts — a reader is given two incompatible accounts of one click',
  )
  assert.match(
    smtp,
    /do \*\*not\*\* reach SMTP themselves/,
    'the SMTP section no longer says what the buttons do NOT do, so a reader arriving there first is '
    + 'left with the mailto contrast and no correction until the next section',
  )
})

// ---------------------------------------------------------------------------
// THE SEND AXIS, ADDED IN r34 (Codex HIGH 2) — THE ONE THE THREE-SITE GUARD WAS NOT CHECKING.
//
// r33's guard checked the RECLAIMED/UNRESOLVED axis at all three sites and nothing checked the other
// one. So while that axis was being corrected, the second axis quietly made a stronger claim than the
// code can support: the help documentation asked "Had the message already been handed to SMTP?" and
// answered "After a send means yes". It does not mean yes. `sendEntered` flips BEFORE the `await`, and
// `sendEmail` (lib/mailer.ts) returns `SMTP not configured` — or a from-address validation error —
// before `nodemailer.createTransport` runs at all. Entering the sender is not reaching SMTP.
//
// The three sites are now asked about BOTH axes, and the send axis is asked as three things rather
// than one word, because every site has to be able to NAME the stronger claim in order to deny it:
//
//   * THE WEAKER FACT IS STATED — the sender was ENTERED;
//   * THE DISCLAIMER IS STATED — that this is not proof SMTP was reached;
//   * AND NO SENTENCE AT THE SITE THAT `TALKS_ABOUT_THE_TRANSPORT` RECOGNISES (it names SMTP, a mail
//     server, "on the wire" or "the transport") STATES SOMETHING ABOUT IT WITHOUT A WORD FROM `HEDGED` IN
//     THAT SAME SENTENCE. This last one is the weakest of the three (a hedge word anywhere in the sentence
//     satisfies it) and it is the one that fails on the exact sentence r34 found, because "Had the
//     message already been handed to SMTP?" names SMTP and carries no hedge. It is a check over those
//     four recognised terms (r38): "the message reached the relay" names none of them and is not
//     examined. The first two are what make the check non-vacuous: an empty or silent site fails them.
// ---------------------------------------------------------------------------

/** What `sendEntered` actually establishes, as each site has to say it. */
const SENDER_WAS_ENTERED = /sender (?:was|WAS) (?:entered|ENTERED)|(?:entered|ENTERED) the sender/i
/** …and the negative of it, which is what the two "before one" counts establish. */
const SENDER_WAS_NEVER_ENTERED =
  /never (?:entered|ENTERED)|never called|nothing (?:was )?handed to the sender|PUT NOTHING ON THE WIRE/i
/** The disclaimer: entering the sender is not proof the transport was reached. */
const NOT_PROOF_OF_SMTP =
  /not (?:proof|the same)[\s\S]{0,90}?(?:SMTP|mail server|transport)|without (?:contacting|reaching) a mail server|without constructing a transport|SMTP not configured/i
/**
 * A sentence that names the transport IN ONE OF THESE FOUR TERMS, and so may not assert reaching it
 * bare. Not "any sentence about the transport" (r38): "the relay", "the mail host" and "delivered to
 * the provider" are not matched.
 */
const TALKS_ABOUT_THE_TRANSPORT = /SMTP|mail server|on the wire|the transport/i
/**
 * Any of the hedges that turn such a sentence into the weaker fact. Deliberately generous: the teeth
 * of this check are the two POSITIVE requirements above, and a blacklist that tried to enumerate
 * assertive phrasings would be the proximity rule this branch has already learnt is vacuous.
 */
const HEDGED =
  /\bmay\b|\bmight\b|\bnot\b|\bno\b|nothing|neither|never|cannot|without|unless|provided|probably|likely|weaker|only|depends|rests on|whether|\bif\b/i

/**
 * Sentences of a flattened prose block, split on end punctuation so a QUESTION is its own sentence —
 * which matters, because the false claim r34 found was a question ("Had the message already been
 * handed to SMTP?") answered by the next sentence. Double-quoted spans are NOT stripped here: on this
 * axis the quotes are how a site names the stronger claim in order to deny it, and stripping them
 * would remove the words the check is about.
 */
function axisSentences(prose: string): string[] {
  return prose
    .split(/(?<=[.?!])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0)
}

// ---------------------------------------------------------------------------
// THE STRENGTH OF THE DUPLICATE CLAIM, ADDED IN r35 (Codex HIGH 2) — THE AXIS r34 CHECKED THE
// PRESENCE OF AND NOT THE FORCE OF.
//
// r34 made all three sites state the ENTRY fact and disclaim SMTP. All three then went on saying, in
// the same breath, that a duplicate was LIKELY (the per-row log line and the exported contract) or
// that the customer had PROBABLY received two copies (the documentation). That does not follow from
// the entry fact: `sendEntered` flips before the `await`, and `sendEmail` returns `SMTP not
// configured` — or a from-address validation error — before `nodemailer.createTransport` runs, so
// with SMTP unconfigured BOTH workers are reclaimed-after-send having delivered ZERO copies. The
// honest word is POSSIBLE, and the guard now checks the WORD and not merely the presence of a claim,
// because "likely" is exactly what will come back otherwise — it was written three times already.
//
// AT EVERY SITE, INDEPENDENTLY:
//   * EVERY SENTENCE **THAT `ABOUT_A_DUPLICATE` RECOGNISES** MUST CARRY THE WEAKER MODALITY — possible,
//     may, might, cannot be ruled in or out, unknown, not proof. Universal over the RECOGNISED
//     sentences, one at a time — which is not the same as universal over the site; see r37 below;
//   * AND NO RECOGNISED SENTENCE MAY CARRY ONE OF THE LISTED MODALITIES STRONGER THAN THE EVIDENCE —
//     likely, probable/probably, almost certainly, certainly, definitely, "went out", "will follow"
//     (`OVERSTATES_THE_DUPLICATE`; a stronger word not on that list is not refused).
//
// r36 (Codex r35, HIGH 2) — THE POSITIVE HALF USED TO BE EXISTENTIAL, WHICH IS THE DEFECT THIS BRANCH
// KEEPS RE-WRITING. r35 asked only that `sentences.some(...)` carry a hedge, and left every OTHER
// duplicate sentence to a blacklist of forbidden words. So a site reading "A duplicate delivery is
// possible. A duplicate delivery follows." PASSED: the first sentence satisfied the `some`, and
// `follows` was not a word anybody had thought to blacklist. An unhedged production claim sat beside
// its own hedge and the guard called that compliance — the existential/universal mistake this branch
// has had to remove from one guard after another (a whole-file `includes` is the same error in a
// different dress: a correction sitting beside a stale claim satisfies it).
//
// SO THE STRENGTH TEST IS POSITIVE AND PER-SENTENCE: each sentence that `ABOUT_A_DUPLICATE` recognises
// has to carry the weaker word ITSELF, and a hedge somewhere else in the paragraph does not lend it one. That
// is the direction a blacklist cannot be fixed in — a blacklist can only ever catch the assertive
// words its author enumerated, and "follows" is the proof of that. The blacklist is KEPT, because it
// still earns its place as a SECOND filter in the other direction: "a duplicate is likely, though it
// may not happen" carries a hedge and is still an overclaim, and only the blacklist fails on it — for the
// words it lists ("assuredly" is not one of them; see below).
//
// IT IS DELIBERATELY OVER-INCLUSIVE WITHIN ITS VOCABULARY, AND THAT IS THE SAFE DIRECTION.
// `ABOUT_A_DUPLICATE` matches any sentence using one of its words, including a cross-reference that
// names `describeDuplicateRisk` rather than claiming anything. Narrowing it to "sentences that make a
// claim" would mean enumerating the verbs that constitute a claim — the same enumeration `follows`
// already escaped. So such a sentence has to carry the weaker word too; it costs a word, whereas the
// other error costs a false claim.
//
// r37 (Codex r36 HIGH 5) — THE RECOGNISER IS THE HOLE, AND THIS ROUND RESCOPES THE CLAIM RATHER THAN
// WIDENING IT AGAIN. DECISION: (b).
//
// r36 made the modality requirement per-sentence instead of existential, and that fix was real. But it
// only reaches sentences `ABOUT_A_DUPLICATE` RECOGNISES, and that regex is a list of nouns: "duplicate",
// "second copy", "two emails", "two copies", "twice". So "An extra delivery follows" is not a sentence
// this check examines at all — it is filtered out before the universal per-sentence rule runs, and the
// non-vacuity floor below stays satisfied by the sentences that DO use the listed nouns. r35 widened the
// wording rules, r36 widened them again, and each widening produced the next escape. A GUARD THAT MATCHES
// ENGLISH PROSE IS AN ENUMERATION OF PHRASINGS SOMEBODY THOUGHT OF; there is no vocabulary that closes it,
// so this round does not add "extra delivery" or anything else to the list.
//
// WHAT `assertKnownDuplicateWordingsAreHedged` THEREFORE CLAIMS, EXACTLY: at each of the four sites, every
// sentence using one of the words in `ABOUT_A_DUPLICATE` carries the weaker modality in that same
// sentence, and none of them carries a word from `OVERSTATES_THE_DUPLICATE`. Its value is as a REGRESSION
// CHECK: "likely" was written into these four sites three separate times, and "A duplicate delivery
// follows." sat beside its own hedge until r36. Both of those return through this check.
//
// WHAT IT DOES NOT CLAIM, NAMED SO THE NEXT ROUND DOES NOT HAVE TO FIND IT AGAIN:
//   • A sentence asserting a second delivery WITHOUT any recognised noun ("An extra delivery follows",
//     "the customer is mailed again", "a repeat message goes out") is not examined at all.
//   • An overclaiming modality outside `OVERSTATES_THE_DUPLICATE` ("assuredly", "is guaranteed to")
//     passes the second filter as long as some hedge word is present.
//   • Anything inside double quotes is stripped, on purpose (these sites quote the removed wording).
//   • The floor below proves the recogniser matched something. It is NOT evidence that every claim at
//     the site was reached — that is precisely how this finding hid.
// The part of this file that is NOT a wording check is where the real assurance lives: the driven tests
// above (which arrange a sender that delivers and one that does not, and show the drain cannot tell) and
// the arm-completeness assertion at the `describeDuplicateRisk` site, which proves the guard reads EVERY
// arm of that switch rather than a subset.
//
// DOUBLE-QUOTED SPANS ARE STRIPPED, for the reason the r31 claim-site walk strips them too (the send-axis
// walk above deliberately does NOT — r38 corrected "every other wording guard in this file" here, which
// was false): quoting is how these files cite a claim in order to disown it, and two of these sites quote
// the removed wording in order to say it was wrong ("a duplicate delivery is likely" in the contract's
// r18 paragraph, "likely" in the summary comment). An overclaim written inside double quotes would
// pass here.
//
// WHAT IT DOES NOT COVER: test titles and assertion messages in this file. Until r38 several of them
// called `conflicted` "a probable duplicate" or said a lost claim "implies a duplicate" — contradicting
// the POSSIBLE this block enforces at the operator sites — and r38 reworded them to "possible" /
// "makes a duplicate possible" by hand. Nothing checks that; the four sites this axis walks are the four
// an operator actually reads — the exported contract, the activity-log summary, the per-row log line,
// and the help page.
// ---------------------------------------------------------------------------

/**
 * A sentence that is about a second copy of the email going out, IN ONE OF THESE WORDINGS. An
 * ENUMERATION of nouns, and r37 stopped describing it as anything else: a sentence that asserts a second
 * delivery using none of these words ("An extra delivery follows") is never examined by the checks that
 * filter on it. Do not widen it in answer to the next paraphrase — r35 and r36 each did, and each
 * widening produced the next escape. See the r37 block above for the full residue.
 */
const ABOUT_A_DUPLICATE = /duplicate|second copy|two (?:emails|copies)|twice/i
/** Modality the entry fact cannot support. */
const OVERSTATES_THE_DUPLICATE =
  /\blikely\b|\bprobable\b|\bprobably\b|almost certain|\bcertainly\b|\bdefinitely\b|went out|\bwill follow\b/i
/** — and the strongest modality it can. */
const DUPLICATE_IS_POSSIBLE = /\bpossible\b|\bmay\b|\bmight\b|cannot be ruled|\bunknown\b|not proof/i

/** Sentences with quoted spans removed: a site CITES the removed sentence in order to disown it. */
function strengthSentences(prose: string): string[] {
  return axisSentences(prose.replace(/"[^"]*"/g, ' '))
}

/**
 * THE DUPLICATE-STRENGTH REGRESSION CHECK, asked of one site's prose. Renamed in r37 (Codex r36 HIGH 5)
 * from `assertDuplicateStrength`, because that name asserted a property of the site and this function
 * checks a property of the sentences `ABOUT_A_DUPLICATE` recognises. The r37 block above states the claim
 * and the residue in full.
 */
function assertKnownDuplicateWordingsAreHedged(where: string, prose: string): void {
  const all = strengthSentences(prose)
  const sentences = all.filter((sentence) => ABOUT_A_DUPLICATE.test(sentence))
  assert.ok(
    sentences.length > 0,
    `${where}: not one of its ${all.length} sentence(s) uses a word ABOUT_A_DUPLICATE recognises, so the `
    + 'strength of the claim it makes about a duplicate cannot be checked here at all — and this is one of '
    + 'the four places a reader is told what these counts mean for the customer. (This floor says the '
    + 'recogniser matched something; it is NOT evidence that every claim at this site was reached.)',
  )
  // (i) EVERY RECOGNISED sentence, not one of them (r36, Codex r35 HIGH 2). A hedge in the sentence BEFORE an
  // unhedged claim is not a hedge on that claim; `sentences.some(...)` treated it as one.
  const unhedged = sentences.filter((sentence) => !DUPLICATE_IS_POSSIBLE.test(sentence))
  assert.deepEqual(
    unhedged,
    [],
    `${where}: ${unhedged.length} of ${sentences.length} sentence(s) here name a duplicate WITHOUT `
    + 'carrying the weaker modality in that same sentence (possible / may / might / cannot be ruled in '
    + 'or out / unknown / not proof). Entering the sender is not reaching SMTP: with no SMTP host '
    + 'configured, or a from-address the mailer rejects, both workers are reclaimed-after-send having '
    + 'delivered nothing, so POSSIBLE is the strongest honest word — and it has to be in the sentence '
    + 'that makes the claim. r35 asked only that ONE sentence carry it, which let "A duplicate delivery '
    + 'is possible. A duplicate delivery follows." pass whole. NOTE (r37): this rule is universal only '
    + 'over the sentences ABOUT_A_DUPLICATE RECOGNISES — a second delivery asserted with none of its '
    + `words is not examined here: ${JSON.stringify(unhedged)}`,
  )
  // (ii) AND THE BLACKLIST STAYS, as the filter in the other direction: a sentence can carry the
  // weaker word and still overclaim ("likely, though it may not happen"), and this fails on that for the
  // words `OVERSTATES_THE_DUPLICATE` lists, and no others.
  const overstated = sentences.filter((sentence) => OVERSTATES_THE_DUPLICATE.test(sentence))
  assert.deepEqual(
    overstated,
    [],
    `${where}: ${overstated.length} sentence(s) here call a duplicate LIKELY or PROBABLE. Entering the `
    + 'sender is not reaching SMTP: with no SMTP host configured, or a from-address the mailer rejects, '
    + 'both workers are reclaimed-after-send having delivered nothing, so the strongest honest word is '
    + `POSSIBLE (r35, Codex HIGH 2): ${JSON.stringify(overstated)}`,
  )
}

/** The send axis, asked of one site's prose. */
function assertSendAxis(where: string, prose: string, entryFact: RegExp): void {
  assert.match(
    prose,
    entryFact,
    `${where}: does not state what the send axis actually establishes — that the SENDER WAS ENTERED (or, `
    + 'for a "before one" count, that it was not). That is the weaker fact, and the only one `sendEntered` '
    + 'supports: it flips before the `await`, and `sendEmail` can answer "SMTP not configured" without '
    + 'building a transport',
  )
  const bare = axisSentences(prose).filter(
    (sentence) => TALKS_ABOUT_THE_TRANSPORT.test(sentence) && !HEDGED.test(sentence),
  )
  assert.deepEqual(
    bare,
    [],
    `${where}: ${bare.length} sentence(s) here name SMTP, a mail server, "on the wire" or "the transport" `
    + 'with no hedge word in the same sentence. This is the r34 shape: "Had the message already been '
    + 'handed to SMTP?" answered "means yes" — a definite claim the drain cannot make. (Checks those four '
    + `terms only; a sentence using none of them is not examined.) ${JSON.stringify(bare)}`,
  )
}

test('r33/r34: the three places that state what these counts mean state the same thing, on BOTH axes', () => {
  // THIS IS THE GUARD THE MEDIUM ASKED FOR BY NAME: "a counter whose meaning is stated in three places
  // and corrected in one is how this branch got here." The three places are the exported contract, the
  // activity-log summary an operator reads, and the help documentation. Each is located as its own
  // site — the field's doc comment, the template literal, the documentation section — so a correction
  // made in one of them and not the others fails here. r34 adds the SEND axis to all three: see the
  // block above for why the axis nobody was checking is the one that ended up making a false claim.
  const source = readFileSync(fileURLToPath(new URL('../lib/email-outbox.ts', import.meta.url)), 'utf8')
  const doc = readFileSync(fileURLToPath(new URL('../help-docs/documents-email.md', import.meta.url)), 'utf8')

  // (1) THE EXPORTED CONTRACT. Each field's OWN doc comment, taken as the text between the previous
  // field and it, so a claim made about `conflicted` cannot be satisfied by prose about another field.
  const result = /export type ProcessEmailOutboxResult = \{\n([\s\S]*?)\n\}/.exec(source)
  assert.ok(result, 'lib/email-outbox.ts no longer declares `ProcessEmailOutboxResult`')
  const fields = [...result[1].matchAll(/\/\*\*([\s\S]*?)\*\/\s*\n\s*(\w+): number/g)]
    .map((match) => ({ name: match[2], prose: match[1].replace(/\n\s*\*/g, ' ').replace(/\s+/g, ' ').trim() }))
  const contract = new Map(fields.map((field) => [field.name, field.prose]))
  for (const counter of ['conflicted', 'conflictedWithoutSend', 'unresolvedAfterSend', 'unresolvedWithoutSend']) {
    const prose = contract.get(counter)
    assert.ok(prose, `${counter} has no doc comment of its own in the exported contract`)
    assert.ok(prose.length > 200, `${counter}: its doc comment is ${prose.length} characters, not a contract`)
  }
  // THE TWO THAT CLAIM A RECLAIM SAY IT IS ESTABLISHED…
  for (const counter of ['conflicted', 'conflictedWithoutSend']) {
    assert.match(
      contract.get(counter)!,
      /RECLAIM ESTABLISHED/,
      `${counter}: does not say the reclaim is ESTABLISHED, which is the only thing that separates it `
      + 'from the unresolved counts',
    )
  }
  // …AND THE TWO THAT DO NOT, SAY SO, and do not describe themselves as a takeover.
  for (const counter of ['unresolvedAfterSend', 'unresolvedWithoutSend']) {
    const prose = contract.get(counter)!
    assert.match(prose, /NO RECLAIM ESTABLISHED|no reclaim established/, `${counter}: does not say what it is not`)
    assert.doesNotMatch(
      prose,
      /another worker (?:had )?(?:reclaimed|took over|holds)/i,
      `${counter}: describes itself as another worker taking the row over, which is what it exists to `
      + 'stop claiming',
    )
  }

  // (1b) AND THE SECOND AXIS, AT THE SAME SITE (r34, Codex HIGH 2). The two "after a send" counters
  // state the ENTRY fact; the two "before one" counters state its negative, which is the one corner
  // where this axis is decisive — a sender never entered cannot have reached SMTP.
  for (const counter of ['conflicted', 'unresolvedAfterSend']) {
    assertSendAxis(`the exported contract's ${counter}`, contract.get(counter)!, SENDER_WAS_ENTERED)
  }
  for (const counter of ['conflictedWithoutSend', 'unresolvedWithoutSend']) {
    assertSendAxis(`the exported contract's ${counter}`, contract.get(counter)!, SENDER_WAS_NEVER_ENTERED)
  }
  // AND THE DISCLAIMER IS STATED WHERE THE STRONGER READING IS TEMPTING — on the counter that is read
  // as "a duplicate went out". Asserted of `conflicted` because that is the one an operator acts on.
  assert.match(
    contract.get('conflicted')!,
    NOT_PROOF_OF_SMTP,
    "the exported contract's `conflicted` no longer says that entering the sender is NOT proof SMTP was "
    + 'reached. Without that sentence the counter reads as "the message went out", which is false '
    + 'whenever SMTP is unconfigured or the from-address is rejected — `sendEmail` returns before it '
    + 'builds a transport on both paths',
  )

  // (1c) AND THE STRENGTH OF WHAT IT CLAIMS ABOUT THE CUSTOMER (r35, Codex HIGH 2). This field used to
  // say a duplicate send was LIKELY, unconditionally.
  assertKnownDuplicateWordingsAreHedged("the exported contract's `conflicted`", contract.get('conflicted')!)

  // (2) THE ACTIVITY SUMMARY. Located as the one template that names these counters, and every counter
  // in the contract must appear in it — a count nobody logs is a count nobody reads.
  const summary = /description: `Email outbox:([\s\S]*?)`,\n/.exec(source)
  assert.ok(summary, 'the activity summary template for the email outbox is no longer where this reads it')
  const label = summary[1]
  // THE SITE IS THE TEMPLATE *PLUS* THE COMMENT THAT SAYS WHAT ITS WORDS MEAN (r34). A label of four
  // short phrases cannot carry a claim on its own; what it can do is be spelled in the weaker words,
  // and say beside itself why. Located as one region so neither half can be read from somewhere else.
  const summarySite = /action: 'email_outbox_processed',([\s\S]*?)resolveUser: false,/.exec(source)
  assert.ok(summarySite, 'the email-outbox activity-log call is no longer the shape this guard locates')
  const summaryProse = summarySite[1]
    .split('\n')
    .filter((line) => /^\s*\/\//.test(line))
    .map((line) => line.replace(/^\s*\/\/\s?/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  assert.ok(
    summaryProse.length > 300,
    `the comment over the activity summary is ${summaryProse.length} characters, which is not the `
    + 'rationale this guard reads — a stub would satisfy the checks below by holding no prose at all',
  )
  assert.doesNotMatch(
    label,
    /fenced/,
    'the summary still labels these counts "fenced", which reads as "another run took this row over" — '
    + 'true of two of the six outcomes and asserted of all of them',
  )
  for (const counter of ['conflicted', 'conflictedWithoutSend', 'unresolvedAfterSend', 'unresolvedWithoutSend']) {
    assert.ok(
      label.includes(`result.${counter}`),
      `the activity summary does not report result.${counter}, so that outcome is invisible to an operator`,
    )
  }
  assert.match(label, /reclaimed after a send/, 'the summary no longer distinguishes the established reclaims')
  assert.match(label, /unresolved after a send/, 'the summary no longer distinguishes the unattributed refusals')

  // (2b) AND THE SEND AXIS, AT THIS SITE (r34, Codex HIGH 2). The LABEL may not name SMTP — "after
  // SMTP" would assert of every row here something true of only some — and the comment beside it must
  // say what "after a send" does establish, and that it is not proof the transport was reached.
  assert.doesNotMatch(
    label,
    /SMTP|mail server/i,
    'the activity summary now labels these counts by SMTP. What the drain records is that the SENDER WAS '
    + 'ENTERED; `sendEmail` can answer "SMTP not configured" without building a transport, so an '
    + 'SMTP-named label asserts of every row something true of only some',
  )
  assertSendAxis('the activity-summary site', summaryProse, SENDER_WAS_ENTERED)
  assertKnownDuplicateWordingsAreHedged('the activity-summary site', summaryProse)
  assert.match(
    summaryProse,
    NOT_PROOF_OF_SMTP,
    'the comment over the activity summary no longer says that "after a send" is not proof SMTP was '
    + 'reached, so the one place an operator meets these words has nothing telling them what the words '
    + 'stop short of',
  )

  // (3) THE HELP DOCUMENTATION, as its own section — from its bullet to the next top-level bullet, so
  // the claims below are read off the paragraphs that describe these counts and not off the whole file.
  const from = doc.indexOf('- **What the four contention counts in the activity log mean.**')
  assert.notEqual(from, -1, 'help-docs/documents-email.md no longer documents the contention counts')
  const rest = doc.slice(from + 1)
  const to = rest.search(/\n(?:- \*\*|#)/)
  const section = to === -1 ? rest : rest.slice(0, to)
  assert.ok(section.length > 600, `the documented section is ${section.length} characters, not an explanation`)
  // WHITESPACE COLLAPSED before any claim is matched: markdown wraps its paragraphs, so a phrase that
  // straddles a line break is present to a reader and absent to `includes`. Matching the wrapped text
  // would make every check below pass or fail on where the line happened to break.
  const flat = section.replace(/\s+/g, ' ')
  assert.doesNotMatch(
    flat,
    /A \*fenced\* email is one\s+this run had claimed and another run took over/,
    'the documentation still defines every one of these counts as another run taking the row over',
  )
  assert.match(flat, /\*\*Reclaimed\*\* means yes/, 'the documentation no longer says what "reclaimed" establishes')
  assert.match(flat, /\*\*Unresolved\*\* means no/, 'the documentation no longer says what "unresolved" does not')
  assert.match(
    flat,
    /missing evidence/,
    'the documentation no longer tells a reader that an unresolved count is missing evidence rather than '
    + 'contention, which is the operational difference the MEDIUM was about',
  )
  // AND THE SAMPLE LINE IT QUOTES IS THE LINE THE CODE ACTUALLY WRITES. A documented example that has
  // drifted from the template is a fourth statement of the meaning, disagreeing with the other three.
  for (const words of ['reclaimed after a send', 'reclaimed before one', 'unresolved after a send', 'unresolved before one']) {
    assert.ok(
      flat.includes(words) && label.includes(words),
      `"${words}" is not in both the documented sample line and the template that writes it`,
    )
  }

  // (3b) AND THE SEND AXIS, AT THIS SITE (r34, Codex HIGH 2) — the site the false claim was actually
  // made at. It asked "Had the message already been handed to SMTP?" and answered "After a send means
  // yes", which is a definite claim about a fact the drain does not have.
  assertSendAxis('the help documentation', flat, SENDER_WAS_ENTERED)
  assertKnownDuplicateWordingsAreHedged('the help documentation', flat)
  assert.match(
    flat,
    SENDER_WAS_NEVER_ENTERED,
    'the documentation no longer says what "before one" establishes — that the sender was never entered, '
    + 'which is the one corner of this axis that is decisive',
  )
  assert.match(
    flat,
    NOT_PROOF_OF_SMTP,
    'the documentation no longer tells a reader that "after a send" is NOT proof the message reached '
    + 'SMTP. That sentence is the whole of r34\'s HIGH 2: the section used to ask "Had the message '
    + 'already been handed to SMTP?" and answer "means yes"',
  )

  // (4) AND THE PER-ROW LOG LINE, WHICH IS THE FOURTH STATEMENT OF THIS AND THE ONE r35 FOUND WRONG.
  // `describeDuplicateRisk` is where "A duplicate delivery is likely" was printed; it is located as
  // its own region so a correction made in the contract and the documentation and not in the sentence
  // the drain actually writes fails here — which is the three-places-one-correction shape this whole
  // test exists for.
  const risk = /const describeDuplicateRisk = \(loss: ClaimLoss\): string => \{([\s\S]*?)\n  \}/.exec(source)
  assert.ok(
    risk,
    'lib/email-outbox.ts no longer declares `describeDuplicateRisk` the way this guard locates it',
  )
  const riskArms = [...risk[1].matchAll(/'([^']*)'/g)].map((match) => match[1]).join(' ')
  assert.ok(
    riskArms.length > 200,
    `the arms of describeDuplicateRisk are ${riskArms.length} characters of text, which is not the four `
    + 'verdicts this guard is reading',
  )

  // (4a) AND THE SET OF ARMS IT READS IS PROVABLY THE WHOLE SET (r37). The modality check below filters
  // sentences through `ABOUT_A_DUPLICATE`, which is an enumeration of wordings and is now described as
  // one. The ONE completeness claim this site can actually make is structural and about the arms rather
  // than their words: `describeDuplicateRisk` must decide every `ClaimLoss` kind BY NAME and must carry
  // no `default:`, so `riskArms` above is the whole of what this function can print and not a subset
  // somebody remembered. Add a seventh kind and this goes red rather than silently going unchecked.
  const riskUnion = /type ClaimLoss =\n([\s\S]*?)\n\n/.exec(source)
  assert.ok(riskUnion, 'lib/email-outbox.ts no longer declares a `ClaimLoss` union, so nothing below read it')
  const riskKinds = [...riskUnion[1].matchAll(/\{ kind: '([a-z-]+)'/g)].map((match) => match[1])
  assert.ok(riskKinds.length >= 6, `the walk found ${riskKinds.length} ClaimLoss kinds — it read nothing useful`)
  assert.doesNotMatch(
    risk[1],
    /\bdefault:/,
    '`describeDuplicateRisk` grew a `default:`, so a new ClaimLoss kind now prints a duplicate verdict '
    + 'nobody chose — and the arm walk below can no longer show it read every verdict this function emits',
  )
  const riskCases = [...risk[1].matchAll(/case '([a-z-]+)':/g)].map((match) => match[1])
  assert.deepEqual(
    [...riskCases].sort(),
    [...riskKinds].sort(),
    `describeDuplicateRisk decides ${JSON.stringify(riskCases.sort())} but ClaimLoss declares `
    + `${JSON.stringify(riskKinds.sort())} — the arms read into \`riskArms\` are not all of them, so the `
    + 'modality check below is examining a subset of what an operator can be shown',
  )

  assertKnownDuplicateWordingsAreHedged('the per-row log line (describeDuplicateRisk)', riskArms)
})

// ---------------------------------------------------------------------------
// r31 (Codex r30 HIGH): THE FOUR PLACES THIS MODULE STATES WHAT THE MINT'S PROOF ESTABLISHES,
// CHECKED ONE AT A TIME.
//
// r30 corrected the mint's claim and said in its own commit that it had made the same correction in
// four places. It had not. The MODULE HEADER still said a delegate that also reads a database "is
// refused" full stop, and still called the check one with FOUR named residues; the text over
// `IN_MEMORY_PROOFS` said the same thing in phase 1 and counted "those four" as well. The r30 guard
// passed anyway, because it searched THE WHOLE SOURCE for one corrected sentence and excluded ONE
// exact bad spelling — so a single good sentence anywhere satisfied it while two sites contradicted
// it a few hundred lines away. That is precisely the vacuous shape this branch has spent thirty
// rounds removing from its production guards, reproduced in a guard about the guards.
//
// So the wording is checked PER SITE, and each site is its own test. For each one, independently:
//
//   * THE CORRECTED CLAIM MUST BE THERE — one sentence that asserts a refusal AND carries the
//     mint-time bound, in that same sentence, so the qualifier cannot be stranded in a different
//     paragraph from the claim it qualifies;
//   * NO RECOGNISED SENTENCE MAY ASSERT THE UNBOUNDED CLAIM — a sentence that `DATABASE_READING_DELEGATE`
//     recognises as being about such a delegate, and that says it is refused, must carry the bound in
//     that same sentence. That recogniser is an ENUMERATION of wordings (r37): a sentence describing
//     such a delegate in words it does not list is not reached, so this is a regression check over the
//     phrasings this file has actually used and not a universal property of it;
//   * EVERY RESIDUE COUNT THE SITE STATES IN A FORM `statedCounts` RECOGNISES — a number WORD from one
//     to nine within thirty characters of a residue word (`RESIDUE_COUNT_CONTEXT`) — MUST EQUAL THE
//     LENGTH OF THE RESIDUE LIST ITSELF, which is read off the lettered items rather than written down
//     here, so adding residue (f) turns a site that still says "five" red. A count written as a numeral
//     ("5 residues"), as a word past nine, or further than thirty characters from the context word is
//     NOT reached (r38: this bullet used to say "every residue count the site states").
//
// A ZERO MATCH IS NEVER A PASS. Each site is located by an anchor that must match exactly one doc
// comment, the block must be a substantial one, and the positive assertions above mean an empty or
// claim-free block fails rather than passes silently.
//
// WHAT THIS GUARD DOES NOT ESTABLISH, stated because this round is about claims outrunning their
// evidence. (i) DOUBLE-QUOTED TEXT IS REMOVED before the sentences are examined: both remaining
// mentions of the old sentence are CITATIONS of it inside quotes ("This does NOT say ..."), and
// quoting is how this file disowns a claim. An overclaim written inside double quotes would pass.
// (ii) It is a check on WORDING ONLY. It cannot tell whether the sentence it approves is true of the
// code; what establishes that is the control test that mints exactly the delegate residue (e)
// describes (`tests/email-outbox-injection-shape.test.ts`, "r30 HIGH: a read-through delegate whose
// source FILLS UP after the mint is refused AT THE SWEEP"). THAT CITATION IS ITSELF CHECKED, in the
// cross-module test below: r31 shipped it naming a test title that did not exist, which is this
// round's own defect class — a claim pointing at evidence nobody had resolved — so the file and
// title are now READ OUT OF THE CONTRACT and the named test must be found in the named file.

/** Every doc comment in a source file, in order. */
function docComments(source: string): string[] {
  return [...source.matchAll(/\/\*\*[\s\S]*?\*\//g)].map((match) => match[0])
}

/** A doc block with its comment furniture removed, so a claim can be matched as prose. */
function asProse(block: string): string {
  return block.replace(/\n\s*\*/g, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * The one doc comment carrying `anchor`. Exactly one: an anchor that matches none means the site
 * was renamed or deleted (which must fail, not silently check nothing), and one that matches
 * several means the anchor no longer identifies a site.
 */
function locateClaimSiteBlock(source: string, site: { name: string; anchor: string }): string {
  const matching = docComments(source).filter((block) => block.includes(site.anchor))
  assert.equal(
    matching.length,
    1,
    `${site.name}: its anchor (${site.anchor}) matched ${matching.length} doc comments, not 1 — the site `
    + 'was renamed, moved or deleted, so nothing below checked the claim it is supposed to state',
  )
  assert.ok(
    asProse(matching[0]).length > 600,
    `${site.name}: its doc block is only ${asProse(matching[0]).length} characters, which is not the `
    + 'contract this guard is reading — a stub would satisfy the absence checks below by holding no '
    + 'prose at all',
  )
  return matching[0]
}

function locateClaimSite(source: string, site: { name: string; anchor: string }): string {
  return asProse(locateClaimSiteBlock(source, site))
}

/**
 * The ONE comment carrying `anchor` — the enclosing doc block, or the contiguous run of `//` lines.
 * Structural, not a character window: a promise two comments away is a different statement.
 */
function commentContaining(source: string, anchor: string): string {
  const enclosing = docComments(source).filter((block) => block.includes(anchor))
  if (enclosing.length === 1) return asProse(enclosing[0])
  assert.equal(enclosing.length, 0, `the anchor "${anchor}" is in ${enclosing.length} doc comments`)
  const lines = source.split('\n')
  const at = lines.findIndex((line) => line.includes(anchor))
  assert.notEqual(at, -1, `the anchor "${anchor}" is in no comment and no line of the file`)
  const isComment = (line: string | undefined) => line !== undefined && /^\s*\/\//.test(line)
  assert.ok(isComment(lines[at]), `the anchor "${anchor}" is not on a comment line`)
  let first = at
  while (isComment(lines[first - 1])) first -= 1
  let last = at
  while (isComment(lines[last + 1])) last += 1
  return lines.slice(first, last + 1).join(' ').replace(/\s*\/\/\s*/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Sentences, with double-quoted spans removed — see (i) above for why. */
function claimSentences(prose: string): string[] {
  return prose
    .replace(/"[^"]*"/g, ' ')
    .split(/(?<=\.)\s+(?=[A-Z"`([])/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0)
}

/** A sentence whose subject is a delegate that reads a database as well as its array. */
const DATABASE_READING_DELEGATE = /also (?:reads|serves) a database|database-serving delegate|read-through delegate/i
/** A sentence that says such a delegate does not get through. */
const ASSERTS_A_REFUSAL = /refus/i
/** The bound r30 added and r31 is making agree everywhere: the sample is taken once, at mint time. */
const MINT_TIME_BOUND = /at mint time|at that instant|right now|negative sample|point-in-time/i
/** The corrected claim, stated positively. Every site must carry it. */
const CORRECTED_CLAIM = /(?:has|holds) an eligible row at mint time/i

const COUNT_WORDS = new Map<string, number>([
  ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5],
  ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9],
])
/** Words that make a nearby number a statement about HOW MANY RESIDUES there are. */
const RESIDUE_COUNT_CONTEXT = /residues?\b|limitations?\b|\(a\)-\(|are named in the mint|full list of|are filed\b/i
/** …and about how many properties the mint establishes. */
const PROPERTY_COUNT_CONTEXT = /checkable propert/i

/**
 * Every number WORD from one to nine (`COUNT_WORDS`) in `prose` with a `context` match within thirty
 * characters. Not every count: a numeral, a larger word or a more distant context word is not returned.
 */
function statedCounts(prose: string, context: RegExp): { value: number; quote: string }[] {
  const words = [...COUNT_WORDS.keys()].join('|')
  return [...prose.matchAll(new RegExp(`\\b(${words})\\b`, 'gi'))].flatMap((match) => {
    const at = match.index
    const window = prose.slice(Math.max(0, at - 30), at + match[0].length + 30)
    if (!context.test(window)) return []
    return [{ value: COUNT_WORDS.get(match[0].toLowerCase())!, quote: window.trim() }]
  })
}

const OUTBOX_SOURCE = readFileSync(fileURLToPath(new URL('../lib/email-outbox.ts', import.meta.url)), 'utf8')

/**
 * The four sites, each anchored on words from its own heading. The mint contract is the one that
 * carries the lettered residue list, so it is also where the expected COUNT comes from.
 */
const CLAIM_SITES = [
  { name: 'the module header', anchor: 'WHY THE CLAIM CARRIES A TOKEN AND EVERY TERMINAL WRITE IS AN updateMany' },
  { name: 'the `EmailOutboxHarness` design history', anchor: 'AND THE MINT NOW SAYS IT IS BEST-EFFORT, IN THOSE WORDS' },
  { name: 'the `IN_MEMORY_PROOFS` contract', anchor: 'ONE DELEGATE\'S PROOF THAT ITS READS ARE ANSWERED OUT OF' },
  { name: 'the `createEmailOutboxHarnessClient` contract', anchor: 'THIS IS A BEST-EFFORT CHECK, AND HERE IS EXACTLY WHERE THE LINE FALLS' },
] as const

const MINT_CONTRACT_SITE = CLAIM_SITES[3]

/** The residue list read off itself: its lettered items, in order, from the mint contract. */
function residueListLetters(): string[] {
  const prose = locateClaimSite(OUTBOX_SOURCE, MINT_CONTRACT_SITE)
  const from = prose.indexOf('are the residue:')
  const to = prose.indexOf('NONE OF (')
  assert.ok(from !== -1, 'the mint contract no longer introduces its residue list with "are the residue:"')
  assert.ok(to > from, 'the mint contract no longer closes its residue list with a "NONE OF (…)" summary')
  const list = prose.slice(from, to)
  const letters = [...list.matchAll(/(?:^|\s)([a-z])\. [A-Z]/g)].map((match) => match[1])
  assert.ok(letters.length > 0, 'no lettered residue items were found, so the expected count came from nowhere')
  assert.deepEqual(
    letters,
    letters.map((_, index) => String.fromCharCode(97 + index)),
    `the residue items are lettered ${letters.join(', ')} — not a contiguous run from "a", so "how many `
    + 'residues are there" has no single answer for the other sites to agree with',
  )
  return letters
}

/** …and the numbered establishments, the same way. */
function establishmentNumbers(): number[] {
  const prose = locateClaimSite(OUTBOX_SOURCE, MINT_CONTRACT_SITE)
  const from = prose.indexOf('not descriptions of an intention:')
  const to = prose.indexOf('WHAT IT DOES NOT ESTABLISH')
  assert.ok(from !== -1 && to > from, 'the mint contract no longer delimits its list of what it establishes')
  const numbers = [...prose.slice(from, to).matchAll(/(?:^|\s)(\d)\. [A-Z]/g)].map((match) => Number(match[1]))
  assert.deepEqual(numbers, numbers.map((_, index) => index + 1), `the establishments are numbered ${numbers.join(', ')}`)
  assert.ok(numbers.length > 0, 'no numbered establishments were found')
  return numbers
}

for (const site of CLAIM_SITES) {
  test(`r31: ${site.name} states the mint-time bound, and no sentence the recognisers match states it unbounded`, () => {
    const prose = locateClaimSite(OUTBOX_SOURCE, site)
    const sentences = claimSentences(prose)
    assert.ok(sentences.length > 3, `${site.name}: only ${sentences.length} sentence(s) were parsed out of it`)

    // (1) THE CORRECTED CLAIM IS HERE — and it is a REFUSAL sentence, not a stray qualifier sitting
    // in a paragraph of its own while the claim it bounds is stated unbounded somewhere else.
    const corrected = sentences.filter((sentence) => CORRECTED_CLAIM.test(sentence))
    assert.ok(
      corrected.length > 0,
      `${site.name}: does not state the corrected claim ("…has/holds an eligible row at mint time"). `
      + `Sentences searched: ${sentences.length}`,
    )
    for (const sentence of corrected) {
      assert.match(
        sentence,
        ASSERTS_A_REFUSAL,
        `${site.name}: states the mint-time bound in a sentence that does not say what it bounds `
        + `(a refusal): ${JSON.stringify(sentence)}`,
      )
    }

    // (2) AND NO SENTENCE THE RECOGNISERS MATCH ASSERTS THE UNBOUNDED CLAIM. This is the shape r30 left
    // in two of the four sites: the subject is a delegate that also reads a database, the predicate is
    // that it is refused, and there is no "at mint time" anywhere in the sentence. All three halves are
    // enumerations (`DATABASE_READING_DELEGATE`, `ASSERTS_A_REFUSAL`, `MINT_TIME_BOUND`): a sentence that
    // names such a delegate in other words, or says it "is turned away", is not reached (r38).
    const unbounded = sentences.filter(
      (sentence) => DATABASE_READING_DELEGATE.test(sentence)
        && ASSERTS_A_REFUSAL.test(sentence)
        && !MINT_TIME_BOUND.test(sentence),
    )
    assert.deepEqual(
      unbounded,
      [],
      `${site.name}: ${unbounded.length} sentence(s) here say — in wording DATABASE_READING_DELEGATE and `
      + 'ASSERTS_A_REFUSAL recognise — that a database-reading delegate is refused without the mint-time '
      + 'bound, which is more than phase 1 establishes: it is ONE negative sample. (A regression check over '
      + `known wordings, not a property of every sentence here.) ${JSON.stringify(unbounded)}`,
    )

    // (3) AND EVERY RESIDUE COUNT IT STATES **IN A FORM `statedCounts` RECOGNISES** AGREES WITH THE LIST.
    // The expected number is read off the lettered items in the mint contract, so the recognised counts
    // at the four sites are all checked against the same list. A numeral, a word past nine or a count far
    // from its context word is not reached — see the bullet over `CLAIM_SITES` (r38).
    const expected = residueListLetters().length
    const counts = statedCounts(prose, RESIDUE_COUNT_CONTEXT)
    assert.ok(
      counts.length > 0,
      `${site.name}: states no residue count at all, so a reader here is not told how many there are `
      + 'and this assertion checked nothing',
    )
    for (const count of counts) {
      assert.equal(
        count.value,
        expected,
        `${site.name}: states ${count.value} residue(s) where the list itself has ${expected} `
        + `(a–${String.fromCharCode(96 + expected)}): "${count.quote}"`,
      )
    }
  })
}

test('r31: the residue list, the establishment list and the counts of them this walk recognises agree across the module', () => {
  // The per-site counts above (those `statedCounts` recognises) are checked against this list, so the
  // recognised counts at the four sites cannot drift apart from each other. THIS test pins the list's own length, once and in one place, so that adding or
  // dropping a residue is a decision somebody makes here rather than a number that quietly disagrees
  // with four paragraphs. It also covers two statements of the count that are not number words: ranges
  // written "(a)-(x)" and the count of properties the contract numbers (as `statedCounts` recognises it).
  const letters = residueListLetters()
  assert.equal(letters.length, 5, `the residue list has ${letters.length} items; r30 declared the fifth`)
  const lastLetter = letters[letters.length - 1]

  // EVERY RANGE IN THE MODULE WRITTEN EXACTLY "(a)-(x)" — a hyphen, starting at (a); "(b)-(d)", "(a)–(e)"
  // with an en dash, or "(a) to (e)" are not matched (r38) — and each is one of exactly two legitimate things: a summary
  // of the WHOLE list (so x is its last letter), or, inside residue (n), a reference to the items
  // BEFORE it (so x is n's predecessor — residue (e) says "(a)-(d) do not cover it"). Which one a
  // range is, is decided by the residue item it stands in, read off the headings rather than guessed
  // from how near it sits to one.
  const block = locateClaimSiteBlock(OUTBOX_SOURCE, MINT_CONTRACT_SITE)
  const headings = [...block.matchAll(/\n\s*\*\s+([a-z])\. [A-Z]/g)].map((match) => ({ letter: match[1], at: match.index }))
  assert.deepEqual(headings.map((heading) => heading.letter), letters, 'the residue headings do not agree with the list')
  const ranges = [...OUTBOX_SOURCE.matchAll(/\(a\)-\(([a-z])\)/g)]
  assert.ok(ranges.length > 0, 'no "(a)-(x)" range over the residue list was found anywhere in the module')
  for (const range of ranges) {
    const inBlock = block.indexOf(range[0])
    assert.notEqual(
      inBlock,
      -1,
      `a range "${range[0]}" appears outside the mint contract, where the list it describes is not `
      + 'declared, so nothing keeps it in step with the list',
    )
    const standsIn = headings.filter((heading) => heading.at < inBlock).pop()
    const namesPrecedingItems = standsIn !== undefined
      && standsIn.letter === String.fromCharCode(range[1].charCodeAt(0) + 1)
    assert.ok(
      range[1] === lastLetter || namesPrecedingItems,
      `"${range[0]}" in residue (${standsIn?.letter ?? 'none'}) is neither a summary of the whole list `
      + `(which runs a–${lastLetter}) nor a reference to the items before the one it stands in`,
    )
  }

  const properties = establishmentNumbers().length
  const stated = statedCounts(asProse(OUTBOX_SOURCE), PROPERTY_COUNT_CONTEXT)
  assert.ok(stated.length > 0, 'nothing in the module states how many properties the mint establishes')
  for (const count of stated) {
    assert.equal(
      count.value,
      properties,
      `a site states ${count.value} checkable propert(ies) where the mint contract lists ${properties}: "${count.quote}"`,
    )
  }

  // AND THE FIFTH RESIDUE IS STILL THE CASE CODEX r29 FOUND, named where it is declared, with the
  // drain-time check that covers it pointed at from there. A renamed residue (e) that no longer
  // describes the empty-at-mint read-through delegate would satisfy the counts above and nothing else.
  const mintContract = locateClaimSite(OUTBOX_SOURCE, MINT_CONTRACT_SITE)
  assert.match(mintContract, /e\. A READ-THROUGH DELEGATE WHOSE BACKING SOURCE IS EMPTY WHEN IT IS MINTED/)
  assert.match(mintContract, /refuseSweptRowsFromOutsideTheStore/)

  // AND THE CONTROL TEST IT CITES RESOLVES. The contract answers "what establishes that residue (e)
  // is a real case and not a story?" by naming a test. r31 shipped that citation naming a title that
  // DID NOT EXIST — a pointer at evidence nobody had followed, which is the exact defect class this
  // round is about, sitting inside the paragraph correcting it. The file and the title are read OUT
  // OF THE CONTRACT rather than repeated here, so this cannot pass by agreeing with a copy of
  // itself: rename either side and the citation stops resolving.
  const citation = mintContract.match(/\(`(tests\/[^`]+)`, "([^"]+)"\)/)
  assert.ok(
    citation,
    'residue (e) no longer cites a control test as (`tests/…`, "its title"), so what establishes that '
    + 'the residue is a reachable case is not stated where the residue is declared',
  )
  const [, citedFile, citedTitle] = citation
  const citedSource = readFileSync(fileURLToPath(new URL(`../${citedFile}`, import.meta.url)), 'utf8')
  assert.ok(
    citedSource.includes(`test('${citedTitle.replace(/'/g, "\\'")}'`)
    || citedSource.includes(`test("${citedTitle}"`),
    `the mint contract cites ${citedFile} test "${citedTitle}" as what mints residue (e)'s delegate on `
    + 'purpose, and no test of that name is in that file — the citation does not resolve, so a reader '
    + 'sent to the evidence finds nothing',
  )
  assert.equal(
    [...OUTBOX_SOURCE.matchAll(/refuseSweptRowsFromOutsideTheStore\(/g)].length,
    2,
    'the sweep-time provenance check is not called exactly once (plus its own definition)',
  )
})

test('r31: the enqueue contract says a delivery is QUEUED, not that one will happen', () => {
  // Codex r30 MEDIUM 1. `already_queued` establishes only that a matching PENDING or PROCESSING row
  // exists. That row may already be on the wire, and it may still end FAILED — the recipient is
  // suppressed, the send fails permanently, or the attempt budget is spent. "WILL be delivered" was
  // therefore the same overclaim this branch removed from the operator-facing incident records, left
  // standing in the enqueue contract and in the action comment that quotes it.
  const sites = [
    {
      name: 'the `QueueEmailOutcome` contract',
      file: '../lib/email-outbox.ts',
      anchor: '`already_queued` is not a failure',
      required: [/IS ALREADY QUEUED/, /NOT A PROMISE OF DELIVERY/, /may still end FAILED/],
    },
    {
      name: 'the operator action that reports it',
      file: '../app/actions/email.ts',
      anchor: 'comes back as `already_queued`',
      required: [/already QUEUED/, /not necessarily delivered/],
    },
  ]
  // TWO EXACT OVERCLAIM SPELLINGS ARE FORBIDDEN IN THE WHOLE FILE; two looser phrasings are forbidden IN
  // THE COMMENT THAT DOCUMENTS THE OUTCOME, because elsewhere in these files they are about other
  // subjects entirely (a refusal "on its way out of here", for one). These are regression lists: a
  // delivery promise in any other wording ("is sure to arrive") is not caught (r38 renamed the list,
  // whose old name claimed more than two spellings can hold).
  const knownPromiseSpellingsAbsentFromFile = [/will be delivered/i, /guaranteed to be delivered/i]
  const notInThisComment = [/on its way/i, /is already (?:being )?sent/i]

  for (const site of sites) {
    const source = readFileSync(fileURLToPath(new URL(site.file, import.meta.url)), 'utf8')
    const comment = commentContaining(source, site.anchor)
    assert.ok(
      comment.length > 120,
      `${site.name}: the comment carrying its anchor is ${comment.length} characters, which is not the `
      + 'contract this guard is reading',
    )
    for (const required of site.required) {
      assert.match(comment, required, `${site.name}: no longer says what the row actually establishes`)
    }
    for (const promise of [...knownPromiseSpellingsAbsentFromFile, ...notInThisComment]) {
      assert.doesNotMatch(
        comment,
        promise,
        `${site.name}: promises delivery from an enqueue outcome that establishes only that a delivery `
        + 'is QUEUED — the row may already be on the wire, and it may still end FAILED',
      )
    }
    for (const promise of knownPromiseSpellingsAbsentFromFile) {
      assert.doesNotMatch(source, promise, `${site.file}: promises an enqueued email's delivery in one of the two known spellings this check lists`)
    }
  }
})

test('r30: a claim read-back that FAILS is an answer, not a thrown diagnostic', async () => {
  // The verdict read is issued on a path that is already handling a lost claim. If it threw, the
  // batch would die exactly as it died before MEDIUM 1 was fixed — so the failure becomes a verdict
  // of its own, and the line says which question is unanswered rather than picking an answer.
  let readBacks = 0
  const { client, rows } = await makeClient(
    [makeRow({ id: 'email-1' }), makeRow({ id: 'email-2', referenceId: 'order-2' })],
    {
      commitThenThrowOnFirstTerminalWrite: () => {},
      throwOnClaimReadBack: () => { readBacks += 1 },
    },
  )

  const { result, logged } = await drainCapturingLog({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      return { success: true }
    },
  })

  assert.equal(readBacks, 1, 'the read-back was not attempted, so this is not the case under test')
  // ROUND 33 (Codex MEDIUM): AND THE NUMBER SAYS THE SAME AS THE SENTENCE. `conflicted` used to be
  // incremented here, so the telemetry reported a takeover and a probable duplicate on the very path
  // whose message refuses to assert either. The two counters are now split by the diagnosis
  // (`establishesAReclaim`), and BOTH halves are pinned: reintroducing the takeover count for this
  // outcome makes the first of these red, and dropping the count altogether makes the second red.
  assert.equal(result.conflicted, 0, 'a failed read-back was counted as another worker taking the row over')
  assert.equal(result.unresolvedAfterSend, 1, 'the refused terminal write was not counted at all')
  assert.equal(rows.find((row) => row.id === 'email-2')?.status, 'SENT', 'the batch died on a failed read-back')

  const conflict = logged.find((line) => line.includes('terminal write REFUSED'))
  assert.ok(conflict, `no conflict was logged; captured: ${JSON.stringify(logged)}`)
  assert.match(conflict, /could not be checked/)
  assert.match(conflict, /is UNKNOWN/)
  assert.doesNotMatch(conflict, /was reclaimed by another worker/)
  assert.doesNotMatch(conflict, /A duplicate delivery is possible/)
})


// ---------------------------------------------------------------------------
// ERASURE: a claimed row must not go to an address whose owner was erased.
// ---------------------------------------------------------------------------

const ERASED_PLACEHOLDER = 'erased@erased.invalid'

test('ERASURE: the preparer refusing (order erased) cancels the claimed row, erases its address, and sends nothing', async () => {
  const { EmailRecipientErasedError } = await import('@/lib/domain/erasure/email-recipient')
  const deliveries: string[] = []
  const { client, rows } = await makeClient([makeRow()])
  const outcome = await drain({
    client, now: () => T0, logActivity: noLog,
    async prepareQueuedEmail() { throw new EmailRecipientErasedError('erased') },
    async sendEmail(m) { deliveries.push(m.to); return { success: true } },
  })
  assert.deepEqual(deliveries, [])
  assert.equal(outcome.failed, 1)
  assert.equal(rows[0].status, 'FAILED')
  assert.equal(rows[0].toEmail, ERASED_PLACEHOLDER)
  assert.equal(rows[0].lockedBy, null)
})

test('ERASURE: the erasure replaces the address WHILE the row is claimed (during preparation): the confirm refuses it and nothing is sent', async () => {
  const deliveries: string[] = []
  const { client, rows } = await makeClient([makeRow()])
  const outcome = await drain({
    client, now: () => T0, logActivity: noLog,
    async prepareQueuedEmail() {
      // What the erasure transaction does to a claimed row: only the address, under only the status condition.
      rows[0].toEmail = ERASED_PLACEHOLDER
      return null
    },
    async sendEmail(m) { deliveries.push(m.to); return { success: true } },
  })
  assert.deepEqual(deliveries, [], 'the sender was never entered')
  assert.equal(outcome.failed, 1)
  assert.equal(rows[0].status, 'FAILED')
  assert.equal(rows[0].toEmail, ERASED_PLACEHOLDER)
})

test('ERASURE: a prepared address that is the erasure placeholder is refused and erased from the row', async () => {
  const deliveries: string[] = []
  const { client, rows } = await makeClient([makeRow()])
  await drain({
    client, now: () => T0, logActivity: noLog,
    async prepareQueuedEmail() { return { to: ERASED_PLACEHOLDER, subject: 's', html: 'h' } },
    async sendEmail(m) { deliveries.push(m.to); return { success: true } },
  })
  assert.deepEqual(deliveries, [])
  assert.equal(rows[0].status, 'FAILED')
  assert.equal(rows[0].toEmail, ERASED_PLACEHOLDER)
})

test('NOT erased: an address edited on the order after the email was queued is delivered to the live address, exactly as before', async () => {
  const deliveries: string[] = []
  const { client, rows } = await makeClient([makeRow()])
  const outcome = await drain({
    client, now: () => T0, logActivity: noLog,
    async prepareQueuedEmail() { return { to: 'edited.address@example.test', subject: 's', html: 'h' } },
    async sendEmail(m) { deliveries.push(m.to); return { success: true } },
  })
  assert.deepEqual(deliveries, ['edited.address@example.test'])
  assert.equal(outcome.sent, 1)
  assert.equal(rows[0].status, 'SENT')
  assert.notEqual(rows[0].toEmail, ERASED_PLACEHOLDER, 'the row\'s address is not erased by an ordinary edit')
})

test('ERASURE control: an unchanged recipient is sent normally, so the refusals above are the guard and not the harness', async () => {
  const deliveries: string[] = []
  const { client, rows } = await makeClient([makeRow()])
  await drain({
    client, now: () => T0, logActivity: noLog,
    async prepareQueuedEmail() { return { to: 'customer@example.test', subject: 's', html: 'h' } },
    async sendEmail(m) { deliveries.push(m.to); return { success: true } },
  })
  assert.deepEqual(deliveries, ['customer@example.test'])
  assert.equal(rows[0].status, 'SENT')
})

// ---------------------------------------------------------------------------
// Owner decision 2026-11-18, round-1 review (o3d-hpeg follow-up): a CUSTOMER kind is NEVER reclaimed on elapsed time. A worker that died after the
// DATA command was accepted leaves the row PROCESSING; a reclaim would send the customer a second copy. Only the purchase order (which has its own
// delivery-boundary guard and a 60 s deadline) keeps its one reclaim.
// ---------------------------------------------------------------------------
test('a stale PROCESSING row of a CUSTOMER kind is PARKED as outcome unknown, never reclaimed or re-sent', async () => {
  const deliveries: string[] = []
  const logged: Array<Record<string, unknown>> = []
  const { client, rows } = await makeClient([makeRow({ status: 'PROCESSING', processingStartedAt: T0, lockedBy: 'dead-holder', sendEnteredAt: T0 })])
  const result = await drain({
    client,
    now: () => T_RECLAIM,
    prepareQueuedEmail: noPrepare,
    logActivity: async (entry: Record<string, unknown>) => { logged.push(entry) },
    async sendEmail() {
      deliveries.push('reclaimer')
      return { success: true }
    },
  })
  assert.deepEqual(deliveries, [], 'the sender was never entered')
  assert.equal(result.processed, 0)
  assert.equal(result.parked, 1)
  assert.equal(rows[0].status, 'PARKED_SEND_CAP')
  assert.equal(rows[0].staleReclaimCount, 0, 'not a reclaim')
  assert.match(String((rows[0] as { lastError?: string }).lastError ?? ''), /Outcome unknown/)
  assert.match(String(logged[0]?.description ?? ''), /may or may not have reached the recipient/)
})

test('a stale PROCESSING row of a customer kind whose worker NEVER entered the sender is requeued and sent, not parked as "may have reached the recipient"', async () => {
  const deliveries: string[] = []
  const { client, rows } = await makeClient([makeRow({ status: 'PROCESSING', processingStartedAt: T0, lockedBy: 'dead-holder', sendEnteredAt: null })])
  const result = await drain({
    client,
    now: () => T_RECLAIM,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail() {
      deliveries.push('retry')
      return { success: true }
    },
  })
  assert.equal(result.parked, 0)
  assert.deepEqual(deliveries, ['retry'], 'nothing had been sent, so the retry is the first send')
  assert.equal(rows[0].status, 'SENT')
  assert.equal(rows[0].staleReclaimCount, 0, 'not counted as a reclaim')
  assert.equal(rows[0].attempts, 1, 'but the requeue counts as an attempt')
})

test('a stale never-entered row whose preparation keeps stalling is PARKED after the requeue cap, with an operator notice, and never sent', async () => {
  let sends = 0
  const logged: Array<{ description?: string }> = []
  const { client, rows } = await makeClient([makeRow({ status: 'PROCESSING', processingStartedAt: T0, lockedBy: 'dead-holder', sendEnteredAt: null, attempts: 3 })])
  // Round 1: the 4th attempt (a requeue). Its preparation stalls, so the row is claimed but never settled.
  await drain({
    client, now: () => T_RECLAIM,
    prepareQueuedEmail: async () => { throw new Error('preparation hangs') },
    logActivity: async (e: { description?: string }) => { logged.push(e) },
    async sendEmail() { sends++; return { success: true } },
  })
  assert.equal(sends, 0)
  // The worker died mid-prepare: put the row back as the stale PROCESSING row it would be, at the last attempt.
  rows[0].status = 'PROCESSING'; rows[0].processingStartedAt = T0; rows[0].sendEnteredAt = null; rows[0].lockedBy = 'dead-holder'; rows[0].attempts = 4
  logged.length = 0
  const r = await drain({
    client, now: () => T_RECLAIM, prepareQueuedEmail: noPrepare,
    logActivity: async (e: { description?: string }) => { logged.push(e) },
    async sendEmail() { sends++; return { success: true } },
  })
  assert.equal(r.parked, 1)
  assert.equal(sends, 0, 'nothing was ever sent')
  assert.equal(rows[0].status, 'PARKED_SEND_CAP')
  assert.match(String((rows[0] as { lastError?: string }).lastError ?? ''), /Preparation never completed/)
  assert.match(String(logged[0]?.description ?? ''), /nothing was sent/)
})

test('the purchase order keeps its single reclaim (it has its own delivery-boundary guard)', async () => {
  const { staleReclaimCapForKind, EMAIL_MAX_STALE_RECLAIMS } = await import('@/lib/email-outbox')
  const { PURCHASE_ORDER_EMAIL_KIND } = await import('@/lib/purchase-order-email')
  assert.equal(staleReclaimCapForKind(PURCHASE_ORDER_EMAIL_KIND), EMAIL_MAX_STALE_RECLAIMS)
  for (const kind of ['ACCOUNTING_INVOICE', 'ORDER_CONFIRMATION', 'DISPATCH', 'QUOTATION']) assert.equal(staleReclaimCapForKind(kind), 0, kind)
})

test('every customer send carries a deadline shorter than the stale window, so a reclaim cannot happen while a send runs', async () => {
  const { EMAIL_DEFAULT_SEND_DEADLINE_MS } = await import('@/lib/email-outbox')
  assert.ok(EMAIL_DEFAULT_SEND_DEADLINE_MS > 0 && EMAIL_DEFAULT_SEND_DEADLINE_MS < 15 * 60 * 1000, 'under the 15-minute stale window')
  const seen: Array<number | undefined> = []
  const { client } = await makeClient([makeRow()])
  await drain({
    client,
    now: () => T0,
    prepareQueuedEmail: noPrepare,
    logActivity: noLog,
    async sendEmail(opts: { deadlineMs?: number }) {
      seen.push(opts.deadlineMs)
      return { success: true }
    },
  } as unknown as EmailOutboxHarness)
  assert.deepEqual(seen, [EMAIL_DEFAULT_SEND_DEADLINE_MS])
})

test('a refused settlement write in the catch does not kill the batch, and the activity record is still written', async () => {
  const { client, rows } = await makeClient([makeRow({ id: 'e1' }), makeRow({ id: 'e2' })], { throwOnEveryTerminalWrite: true })
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map((arg) => String(arg)).join(' ')) }
  const activity: Array<{ action: string; metadata?: Record<string, unknown> }> = []
  let prepared = 0
  try {
    const result = await drain({
      client,
      now: () => T0,
      logActivity: async (entry: { action: string; metadata?: Record<string, unknown> }) => { activity.push(entry) },
      async prepareQueuedEmail() {
        prepared += 1
        throw new Error('the invoice PDF could not be rendered')
      },
      async sendEmail() { return { success: true } },
    } as unknown as EmailOutboxHarness)
    assert.equal(prepared, 2, 'the second row must still be processed after the first row refused its settlement')
    assert.equal(result.processed, 2)
    assert.equal(result.failed, 0)
    assert.equal(result.sent, 0)
    assert.equal(result.conflicted + result.conflictedWithoutSend + result.unresolvedAfterSend + result.unresolvedWithoutSend, 0)
  } finally {
    console.warn = originalWarn
  }
  const record = activity.find((entry) => entry.action === 'email_outbox_processed')
  assert.ok(record, 'the email_outbox_processed activity record must still be written')
  assert.equal(record.metadata?.settlementWriteFailed, 2)
  assert.deepEqual(rows.map((row) => row.status), ['PROCESSING', 'PROCESSING'], 'stranded rows stay PROCESSING for the stale reclaim')
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /row e1: could not settle the row after .*claim token .*Original error: .*invoice PDF.*Settlement error: .*could not reach the database/)
})


// ---------------------------------------------------------------------------
// The attempt history (email_outbox_attempts): an accepted send is on record, and a later suppression reads it.
// ---------------------------------------------------------------------------

const attemptEvents = (attempts: Record<string, unknown>[], emailId = 'email-1') => attempts.filter((a) => a.emailOutboxId === emailId).map((a) => String(a.event))

function attemptHarness(
  client: EmailOutboxHarnessClient,
  sender: EmailOutboxHarness['sendEmail'],
  clock: () => Date,
): EmailOutboxHarness {
  return { client, sendEmail: sender, prepareQueuedEmail: noPrepare, logActivity: noLog, now: clock }
}

test('attempt history: an accepted send is recorded even when the SENT update fails, and a later suppression is NOT labelled a pre-dispatch refusal', async () => {
  const world = await makeClient([makeRow({ kind: 'PURCHASE_ORDER', referenceType: 'PurchaseOrder', referenceId: 'po-1' })], { throwOnEveryTerminalWrite: true })
  let now = T0
  const warn = console.warn
  console.warn = () => undefined
  try {
    const first = await drain(attemptHarness(world.client, async () => ({ success: true, messageId: '<accepted-1@mail.test>' }), () => now))
    assert.equal(first.sent, 0, 'the SENT write was failed on purpose, so nothing is counted as sent')
  } finally {
    console.warn = warn
  }

  // The settlement never landed: the row is still PROCESSING and the only proof a copy was handed over is the history.
  assert.equal(world.rows[0].status, 'PROCESSING')
  assert.deepEqual(attemptEvents(world.attempts), ['CLAIMED', 'SEND_ENTERED', 'ACCEPTED'])
  assert.equal(world.attempts[2].providerMessageId, '<accepted-1@mail.test>')

  // A suppression arrives; the stale PROCESSING row is reclaimed (purchase orders are) and reaches the suppression branch.
  const suppressedClient = await makeClient([{ ...world.rows[0] }], { suppressions: { 'customer@example.test': { id: 's1', reason: 'hard bounce' } } })
  suppressedClient.attempts.push(...world.attempts)
  now = T_RECLAIM
  let sends = 0
  const drained = await drain(attemptHarness(suppressedClient.client, async () => { sends++; return { success: true } }, () => now))
  assert.equal(sends, 0, 'a suppressed recipient is never sent to')
  assert.equal(drained.failed, 1)
  const row = suppressedClient.rows[0]
  assert.equal(row.status, 'FAILED')
  assert.match(String((row as unknown as { lastError: string }).lastError), /^Sent earlier; later suppressed/)
  assert.doesNotMatch(String((row as unknown as { lastError: string }).lastError), /^Suppressed recipient/)
  assert.deepEqual(attemptEvents(suppressedClient.attempts), ['CLAIMED', 'SEND_ENTERED', 'ACCEPTED', 'CLAIMED', 'SUPPRESSED_BEFORE_DISPATCH'])
})

test('attempt history: a suppression with no earlier send keeps the plain pre-dispatch label, and the history proves nothing was dispatched', async () => {
  const world = await makeClient([makeRow()], { suppressions: { 'customer@example.test': { id: 's1', reason: 'hard bounce' } } })
  await drain(attemptHarness(world.client, async () => { throw new Error('must not send') }, () => T0))
  const row = world.rows[0] as unknown as { status: string; lastError: string }
  assert.equal(row.status, 'FAILED')
  assert.equal(row.lastError, 'Suppressed recipient: hard bounce (history records no send attempt)')
  assert.deepEqual(attemptEvents(world.attempts), ['CLAIMED', 'SUPPRESSED_BEFORE_DISPATCH'])
})

test('attempt history: a sender that threw leaves SEND_ENTERED + SEND_THREW, and a later suppression says a copy may have been sent', async () => {
  const world = await makeClient([makeRow({ kind: 'PURCHASE_ORDER', referenceType: 'PurchaseOrder', referenceId: 'po-1' })])
  const log = console.error
  console.error = () => undefined
  try {
    await drain(attemptHarness(world.client, async () => { throw new Error('socket reset') }, () => T0))
  } finally {
    console.error = log
  }
  assert.deepEqual(attemptEvents(world.attempts), ['CLAIMED', 'SEND_ENTERED', 'SEND_THREW'])
  const { readEmailAttemptHistory, summariseSendHistory, describeSuppressedRow } = await import('@/lib/email-outbox-attempts')
  const history = summariseSendHistory(await readEmailAttemptHistory(world.client.emailOutboxAttempt, 'email-1'))
  assert.equal(history.accepted, false)
  assert.equal(history.enteredWithoutAnswer, true)
  assert.match(describeSuppressedRow(history, 'hard bounce', 1), /never recorded a definite answer/)
})

test('attempt history: a rejected send records REJECTED with a closed error code, no mail-server text', async () => {
  const world = await makeClient([makeRow()])
  await drain(attemptHarness(world.client, async () => ({ success: false, error: 'tmp fail for customer@example.test' }), () => T0))
  const rejected = world.attempts.find((a) => a.event === 'REJECTED')
  assert.equal(rejected?.errorKind, 'TRANSIENT')
  assert.equal(JSON.stringify(world.attempts).includes('customer@example.test'), false, 'the attempt history must not carry the recipient address')
})

test('attempt history: a history write or read failure at ANY step leaves send, retry, park and fail behaviour identical to having no history', async () => {
  type Scenario = { name: string; row: Partial<EmailOutboxRow>; sender: EmailOutboxHarness['sendEmail']; suppressed?: boolean; at?: Date; guard?: 'value' | 'refused' | 'unknown' | 'throw' }
  const scenarios: Scenario[] = [
    { name: 'delivered', row: {}, sender: async () => ({ success: true }) },
    { name: 'transient failure', row: {}, sender: async () => ({ success: false, error: 'try later' }) },
    { name: 'permanent failure', row: {}, sender: async () => ({ success: false, permanent: true, error: 'no' }) },
    { name: 'unknown outcome', row: {}, sender: async () => ({ success: false, permanent: true, unknownOutcome: true, error: 'unknown' }) },
    { name: 'sender throws', row: {}, sender: async () => { throw new Error('socket reset') } },
    { name: 'suppressed', row: {}, sender: async () => { throw new Error('must not send') }, suppressed: true },
    { name: 'PO guard: delivered', row: { kind: 'PURCHASE_ORDER' }, sender: async () => ({ success: true }), guard: 'value' },
    { name: 'PO guard: refused', row: { kind: 'PURCHASE_ORDER' }, sender: async () => ({ success: true }), guard: 'refused' },
    { name: 'PO guard: unknown', row: { kind: 'PURCHASE_ORDER' }, sender: async () => ({ success: true }), guard: 'unknown' },
    { name: 'PO guard: throws after send', row: { kind: 'PURCHASE_ORDER' }, sender: async () => ({ success: true }), guard: 'throw' },
  ]
  const quiet = { error: console.error, warn: console.warn }
  console.error = () => undefined
  console.warn = () => undefined
  try {
    for (const scenario of scenarios) {
      const outcome = async (options: MakeClientOptions) => {
        let sends = 0
        const world = await makeClient([makeRow(scenario.row)], {
          ...options,
          ...(scenario.suppressed ? { suppressions: { 'customer@example.test': { id: 's1', reason: 'hard bounce' } } } : {}),
        })
        const sender: EmailOutboxHarness['sendEmail'] = async (m) => { sends++; return scenario.sender(m) }
        const guard = scenario.guard
        const prepare = guard === undefined ? noPrepare : (async () => ({
          to: 'customer@example.test',
          subject: 'PO',
          html: 'x',
          attachments: [],
          sendGuard: async (send: (signal: AbortSignal) => Promise<unknown>) => {
            if (guard === 'refused') return { refused: 'guard refused' }
            const value = await send(new AbortController().signal)
            if (guard === 'unknown') return { unknown: 'guard backstop' }
            if (guard === 'throw') throw new Error('guard failed after the send')
            return { value }
          },
        })) as unknown as EmailOutboxHarness['prepareQueuedEmail']
        const result = await drain({ client: world.client, sendEmail: sender, prepareQueuedEmail: prepare, logActivity: noLog, now: () => T0 })
        const row = world.rows[0] as unknown as Record<string, unknown>
        return { sends, result, status: row.status, attempts: row.attempts, sendEnteredAt: row.sendEnteredAt, lockedBy: row.lockedBy, sentAt: row.sentAt, availableAt: row.availableAt, lastError: String(row.lastError ?? '').split(' (')[0] }
      }
      const baseline = await outcome({ noAttemptDelegate: true })
      for (const failing of [{ failAttemptEvents: ['*'] }, { failAttemptReads: true }, ...['CLAIMED', 'SEND_ENTERED', 'ACCEPTED', 'REJECTED', 'UNKNOWN_OUTCOME', 'SEND_THREW', 'SUPPRESSED_BEFORE_DISPATCH'].map((e) => ({ failAttemptEvents: [e] }))]) {
        assert.deepEqual(await outcome(failing), baseline, `${scenario.name} with ${JSON.stringify(failing)} differs from the no-history behaviour`)
      }
    }
  } finally {
    console.error = quiet.error
    console.warn = quiet.warn
  }
})

test('attempt history: a failed history read in the suppression branch says no history could be read, not "never sent"', async () => {
  const world = await makeClient([makeRow()], { failAttemptReads: true, suppressions: { 'customer@example.test': { id: 's1', reason: 'hard bounce' } } })
  const log = console.error
  console.error = () => undefined
  try {
    await drain(attemptHarness(world.client, async () => { throw new Error('must not send') }, () => T0))
  } finally {
    console.error = log
  }
  assert.match((world.rows[0] as unknown as { lastError: string }).lastError, /^Suppressed recipient: hard bounce \(no attempt history could be read/)
})

test('attempt history: an earlier UNKNOWN_OUTCOME is not an answer; a later suppression says a copy may have been sent', async () => {
  const world = await makeClient([makeRow({ kind: 'PURCHASE_ORDER', referenceType: 'PurchaseOrder', referenceId: 'po-1' })], { throwOnEveryTerminalWrite: true })
  const quiet = { error: console.error, warn: console.warn }
  console.error = () => undefined
  console.warn = () => undefined
  try {
    await drain(attemptHarness(world.client, async () => ({ success: false, permanent: true, unknownOutcome: true, error: 'unknown' }), () => T0))
  } finally {
    console.error = quiet.error
    console.warn = quiet.warn
  }
  assert.deepEqual(attemptEvents(world.attempts), ['CLAIMED', 'SEND_ENTERED', 'UNKNOWN_OUTCOME'])
  const next = await makeClient([{ ...world.rows[0] }], { suppressions: { 'customer@example.test': { id: 's1', reason: 'hard bounce' } } })
  next.attempts.push(...world.attempts)
  await drain(attemptHarness(next.client, async () => { throw new Error('must not send') }, () => T_RECLAIM))
  const lastError = (next.rows[0] as unknown as { lastError: string }).lastError
  assert.match(lastError, /a copy may already have been handed to a mail server/)
})

test('attempt history: on the purchase-order send-guard path the history is written after the guard returns, in order', async () => {
  const world = await makeClient([makeRow({ kind: 'PURCHASE_ORDER', referenceType: 'PurchaseOrder', referenceId: 'po-1' })])
  let insideGuardAfterSend = -1
  const prepare = (async () => ({
    to: 'customer@example.test',
    subject: 'PO',
    html: 'x',
    attachments: [],
    sendGuard: async (send: (signal: AbortSignal) => Promise<unknown>) => {
      const value = await send(new AbortController().signal)
      insideGuardAfterSend = world.attempts.length
      return { value }
    },
  })) as unknown as EmailOutboxHarness['prepareQueuedEmail']
  const result = await drain({ client: world.client, sendEmail: async () => ({ success: true, messageId: '<po@mail.test>' }), prepareQueuedEmail: prepare, logActivity: noLog, now: () => T0 })
  assert.equal(result.sent, 1)
  assert.equal(insideGuardAfterSend, 1, 'only CLAIMED may exist while the guard (its transaction and backstop race) is open')
  assert.deepEqual(attemptEvents(world.attempts), ['CLAIMED', 'SEND_ENTERED', 'ACCEPTED'])
})

// REAL nodemailer against a loopback fake server, so the drain acts on the mailer's own classification of a temporary refusal.
for (const [name, rcpt, expected] of [
  ['a temporary (450) recipient refusal leaves the row PENDING with a backoff and suppresses nothing', '450 4.2.0 greylisted', { status: 'PENDING', suppressed: false }],
  ['a permanent (550) recipient refusal fails the row and suppresses the address', '550 5.1.1 no such user', { status: 'FAILED', suppressed: true }],
] as const) {
  test(name, async () => {
    const server = await startFakeSmtpServer({ replies: { RCPT: rcpt } })
    try {
      const world = await makeClient([makeRow()])
      const smtp = { host: server.host, port: server.port, user: '', pass: '', secure: 'none', fromName: 'X', fromEmail: 'from@example.test', replyTo: '' }
      await drain({ client: world.client, sendEmail: (message) => sendEmailWithSmtpSettings(smtp, message), prepareQueuedEmail: noPrepare, logActivity: noLog, now: () => T0 })
      const [row] = world.rows
      assert.equal(row.status, expected.status)
      assert.equal(row.attempts, 1)
      assert.equal(row.availableAt.getTime() > T0.getTime(), expected.status === 'PENDING')
      assert.equal(attemptEvents(world.attempts).at(-1), 'REJECTED')
      assert.equal(world.attempts.at(-1)?.errorKind, expected.suppressed ? 'INVALID_RECIPIENT' : 'TRANSIENT')
      const suppression = await world.client.emailSuppression.findUnique({ where: { email: 'customer@example.test' }, select: { id: true, reason: true } })
      assert.equal(suppression !== null, expected.suppressed)
    } finally {
      await server.close()
    }
  })
}
