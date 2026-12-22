import assert from 'node:assert/strict'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { mock } from 'node:test'

import { shellConstant } from '../scripts/shell-symbol.ts'

// ---------------------------------------------------------------------------
// Codex r21 HIGH + r22 HIGH x2 — THE CRONTAB HAS EXACTLY ONE EXCLUSION PROTOCOL,
// AND EVERY WRITER JOINS IT.
//
// `reconcileCrontab` snapshots the cron_* settings and then, separately, reads and rewrites the OS
// crontab. Six server actions call it, every one of them AFTER its own commit, and nothing
// serialized the two halves:
//
//   A (Backup screen)              B (Scheduled Jobs screen)
//   commit: backups OFF
//   snapshot -> OFF
//                                  commit: backups ON
//                                  snapshot -> ON
//                                  write crontab: line INSTALLED
//   write crontab: line REMOVED        <- from a snapshot taken before B committed
//
// The end state is an enablement row committed ON, no cron line, and every caller reporting
// `saved`.
//
// Round 21 closed that with a PostgreSQL SESSION ADVISORY LOCK, and round 22 found two ways the
// mechanism did not fit the resource:
//
//   • the lock could be released while the spawned `crontab -` was STILL WRITING (the session dies
//     after the pre-write check), so a second reconciliation could acquire, read newer settings,
//     write — and be overtaken by the first child finishing LAST with its stale snapshot;
//   • `scripts/install.sh` writes the same crontab and cannot take a PostgreSQL lock at all.
//
// The exclusion is now a host-local `flock` on ONE file, whose descriptor is inherited by the
// `crontab -` child and which the installer's shell takes with the same two lines.
//
// WHAT THESE TESTS PIN, and the route each takes:
//   1. LOAD-BEARING. A crontab write still in flight while a second reconciliation is queued: the
//      final crontab is the LATER COMMIT's, and the queued reconciliation re-read the settings
//      only after the in-flight write finished
//                       (backup-schedule.tsx -> saveBackupScheduleSettings, and
//                        cron-jobs-settings.tsx -> saveCronJobSettings, both -> reconcileCrontab)
//   2. LOAD-BEARING. The lock outlives the holding PROCESS's release, because the `crontab -` child
//      holds a duplicate of the descriptor  (lib/crontab-reconcile-lock.ts + lib/crontab-reconcile.ts)
//   3. LOAD-BEARING. An installer reconciliation and an application one cannot interleave, in both
//      directions, using the installer's OWN lock lines lifted out of scripts/install.sh
//   4. the SNAPSHOT is inside the lock, not just the write   (same route as 1, observed at the read)
//   5. an ordinary single save still reconciles                (backup-schedule.tsx -> saveBackup…)
//   6. a wait that expires does not write the crontab and is reported as a failure
//   7. the lock is released when the reconciliation throws, and an acquisition failure is an
//      OUTCOME rather than a throw                                    (lib/crontab-reconcile-lock.ts)
//   8. EVERY writer of this crontab in the whole repository — TypeScript and shell — participates
//                                                                             (repository walk)
//   9. LOAD-BEARING. the app and the installer RESOLVE one file — bash evaluates the installer's own
//      definitions, and the shipped function is asked with the $STATE_DIRECTORY the installer's unit
//      produces                                          (scripts/install.sh + the generated unit)
//  10. LOAD-BEARING. that path survives every write-constraining directive in the SHIPPED hardened
//      unit, which is what round 22 was never checked against  (deploy/systemd/ims-stage.service)
//  11. LOAD-BEARING. an unwritable lock path REFUSES: no crontab read, no crontab write, and a
//      message naming the path and the directive        (backup-schedule.tsx -> saveBackupSchedule…)
//  12. the test-only path override cannot be used by a production process to diverge from the
//      installer                                                       (lib/crontab-reconcile-lock.ts)
//  13. LOAD-BEARING. the lock path REPLACED BY A SYMLINK before an installer re-run: the shipped
//      `prepare_crontab_lock` refuses, and the target keeps its contents, mode, owner and inode
//                                                     (scripts/install.sh, run by a real bash)
//  14. LOAD-BEARING. a DANGLING plant is not created either — no root-side create at a chosen path
//  15. LOAD-BEARING. the same, at the lock DIRECTORY: nothing appears inside the target
//  16. LOAD-BEARING. the prepared lock cannot be replaced from a directory the service user cannot
//      write — with a CONTROL showing round 23's placement can be
//  17. LOAD-BEARING. an UPGRADE puts the RUNNING process on this protocol: the already-active
//      service is RESTARTED, not merely enabled/started, and the restart is a RECORDED systemctl
//      invocation rather than a word in the file        (scripts/install.sh, run by a real bash)
//  18. a restart that fails, or that leaves the unit not active, ABORTS the install rather than
//      letting the installer take a lock that excludes nothing
//  19. the ordering itself: build -> unit -> restart -> guard -> lock, and the crontab section
//      REFUSES to open the lock if the restart did not happen, with a CONTROL that it otherwise does
//
// DETERMINISM. There is no sleep and no timer used to SEQUENCE anything. The interleaving comes
// from two injected barriers — one inside the settings snapshot, one inside a real `crontab`
// executable that parks mid-write — and every wait below is on a FIFO or a process exit, never on
// wall-clock time. The two flock waits that DO carry a timeout are asked for a wait the shipped
// library HONOURS (asserted, see `shellLockProbe`) or are asserted to expire.
//
// A LATER CHANGE AMENDED BOTH HALVES OF THAT PARAGRAPH, because neither was true as written:
//
//   • "a process exit" was `child.on('exit', resolve)`, which is a wait on an EVENT and not on the
//     condition. `exit` fires once; a child already reaped by the time the listener is attached
//     never fires it again, the promise stays pending with nothing holding the loop open, and the
//     runner CANCELS the rest of the file. See `awaitExit`, which waits on the condition.
//   • "`--timeout 0`" was silently rewritten to the library's 60-second constant, so the file spent
//     a full minute of wall clock in a test whose comment said it took none. See `shellLockProbe`.
//
// Every bounded wait added by that round is a FAILURE bound and never a rendezvous: it is sized so
// far above any real handoff that reaching it means the thing genuinely never happened, and it
// reports that by failing the test BY NAME rather than by draining the loop.
//
// WHAT IS REAL HERE. The lock is a real `flock(2)` on a real file. The crontab is a real executable
// on PATH writing a real file. The installer's lock lines are EXTRACTED FROM scripts/install.sh and
// executed by a real `bash`, so a change there breaks these tests rather than passing quietly.
// Only the database and the auth gate are doubled.
// ---------------------------------------------------------------------------

const REPO_ROOT = process.cwd()
const HARNESS = mkdtempSync(join(tmpdir(), 'crontab-lock-'))
/**
 * The `locks` component, needed to compose the harness paths before the module under test can be
 * imported. It is NOT the authority: section 9 asserts it against the module's own exported
 * CRONTAB_RECONCILE_LOCK_DIRNAME and against the shell library's CRONTAB_LOCK_DIRNAME, so a change
 * on either side fails there rather than silently moving what this file measures.
 */
const CRONTAB_LOCK_DIRNAME_EXPECTED = 'locks'
const CRONTAB_FILE = join(HARNESS, 'crontab.txt')
const JOURNAL = join(HARNESS, 'journal.txt')
const WRITE_GATE = join(HARNESS, 'gate-armed')
/**
 * Every shell-side FIFO announce and every shell-side wait for GO is wrapped in `timeout` this many
 * seconds, and a timed-out one exits 124 rather than carrying on as if released. Each is bounded
 * separately, so a child that announces and then waits can live up to twice this; it is an upper
 * bound on how long an ORPHAN survives a failed test, not a handoff budget.
 */
const FIFO_CHILD_BOUND_S = 120
/** The project's own marker for a unit that deliberately does not grant the cron spool. */
const CRON_SPOOL_NOT_GRANTED_MARKER = /^#\s*cron-spool:\s*not granted\s*$/m
const READY_FIFO = join(HARNESS, 'ready.fifo')
const GO_FIFO = join(HARNESS, 'go.fifo')
/**
 * THE ROOT-OWNED CUTOVER NAMESPACE, AS THIS HARNESS PLAYS IT.
 *
 * The shipped lock is `/etc/ims-cutover-state/locks/.crontab-reconcile.lock`, derived on both sides
 * from a literal. A harness cannot create anything in /etc, so `OTI_CUTOVER_STATE_ROOT` moves the
 * ANCHOR — and nothing else: both parties still run the shipped derivation
 * (root + `locks` + `.crontab-reconcile.lock`), the shell through `crontab_lock_paths` and the
 * application through `crontabReconcileLockPath`. What the override cannot exhibit is the
 * root-OWNERSHIP of the real ancestry, which is asserted by the privileged party and is stated as
 * UNPROVEN-here rather than faked: see section 9.
 */
const CUTOVER_ROOT = join(HARNESS, 'cutover-state')
const LOCK_DIR = join(CUTOVER_ROOT, CRONTAB_LOCK_DIRNAME_EXPECTED)
const LOCK_FILE = join(LOCK_DIR, '.crontab-reconcile.lock')
/**
 * Where the lock used to be, for the rollout bridge. It is deliberately left EMPTY for the rest of
 * this file: `prepare_legacy_crontab_lock()` takes no second lock when there is no pre-relocation
 * lock file to take one on, so every other test here measures the canonical exclusion alone.
 */
const LEGACY_STATE_DIR = join(HARNESS, 'legacy-state')
/** Marker for the shim's `ok-then-denied` read mode: present once the first read has been answered. */
const READ_ONCE = join(HARNESS, 'read-once')

// `$STATE_DIRECTORY` is systemd's answer and outranks the test-only override, so it must be absent
// here — otherwise every test below would silently lock a file in a real state directory.
delete process.env.STATE_DIRECTORY
// …and the override is refused outright in production, so a runner that set NODE_ENV=production
// would send every lock below to the repository root instead of the harness.
assert.notEqual(process.env.NODE_ENV, 'production',
  'these tests drive the lock through OTI_CRONTAB_LOCK_PATH, which production refuses')
process.env.OTI_CRONTAB_LOCK_PATH = LOCK_FILE
// …and the ANCHOR of the shared derivation, which outranks both $STATE_DIRECTORY and that override
// Production refuses this one too, so the same NODE_ENV guard covers it.
process.env.OTI_CUTOVER_STATE_ROOT = CUTOVER_ROOT
process.env.CRON_SECRET = 'a1b2c3d4e5f6'
// The installer creates the lock file before anything can lock it, and its own lock lines — which
// several tests below lift out of scripts/install.sh and run for real — now open it READ-ONLY and
// so cannot create it. Mirror that here rather than relying on a writer to bring it into being.
// EXPLICIT MODES, not the runner's umask. `prepare_crontab_lock` REFUSES a lock directory that is
// group- or other-writable and one that is not traversable by others, so a runner with `umask 0`
// would otherwise fail every shell probe here for a reason that has nothing to do with the code
// under test — and a runner with `umask 077` would fail the traversability rule.
mkdirSync(CUTOVER_ROOT, { recursive: true, mode: 0o755 })
chmodSync(CUTOVER_ROOT, 0o755)
mkdirSync(LOCK_DIR, { recursive: true, mode: 0o755 })
chmodSync(LOCK_DIR, 0o755)
mkdirSync(LEGACY_STATE_DIR, { recursive: true, mode: 0o755 })
writeFileSync(LOCK_FILE, '')
// AND THAT THE HARNESS'S OWN PATHS ARE THE ONES THE SHIPPED DERIVATION PRODUCES is asserted in
// section 9, as a test rather than here: if the module ever stopped joining root + dirname +
// filename, every lock test below would silently be locking a file the application does not use and
// they would all still pass.

// A real `crontab` on PATH. `spawn('crontab', ...)` resolves it at call time, so the whole
// read-splice-write path runs for real — and this shim is where the write is OBSERVED from the
// inside: while it is running it records whether the exclusion is still held by anybody, and
// whether it was itself handed the lock descriptor as fd 3.
writeFileSync(join(HARNESS, 'crontab'), `#!/bin/sh
if [ "$1" = "-l" ]; then
  # $OTI_TEST_CRONTAB_READ puts the READ into the states a real crontab reaches, unset meaning the
  # ordinary one so every test written before this knob behaves exactly as it did. The diagnostics
  # are the ones scripts/lib/crontab-lock.sh documents from Debian's Vixie cron, and \`absent\`
  # names the CALLING user because that is the user the application's own \`crontab -l\` asks about.
  case "\${OTI_TEST_CRONTAB_READ:-ok}" in
    ok)      if [ -f '${CRONTAB_FILE}' ]; then cat '${CRONTAB_FILE}'; fi; exit 0 ;;
    # ABSENT UNTIL SOMETHING WRITES ONE, which is what a real crontab does. A fixed "absent" answer
    # would keep saying so after \`crontab -\` had installed the block, and the read-back that
    # confirms the write would then be reading a state no host can be in.
    absent)  if [ -f '${CRONTAB_FILE}' ]; then cat '${CRONTAB_FILE}'; exit 0; fi
             echo "no crontab for $(id -un)" >&2; exit 1 ;;
    denied)  echo "must be privileged to use -u" >&2; exit 1 ;;
    silent)  exit 1 ;;
    # ONE reconciliation reads the crontab TWICE — once to splice into, once to confirm the write
    # landed. This mode answers the first and fails the second, which is the only way to
    # reach the confirmation's unresolved branch: a mode that failed every read would abort before
    # the write ever happened.
    ok-then-denied)
             if [ -f '${READ_ONCE}' ]; then echo "must be privileged to use -u" >&2; exit 1; fi
             : > '${READ_ONCE}'
             if [ -f '${CRONTAB_FILE}' ]; then cat '${CRONTAB_FILE}'; fi; exit 0 ;;
    *)       echo "unmodelled read mode" >&2; exit 1 ;;
  esac
fi
echo "write-start" >> '${JOURNAL}'
if flock --exclusive --timeout 0 '${LOCK_FILE}' true 2>/dev/null; then
  echo "exclusion-absent" >> '${JOURNAL}'
else
  echo "exclusion-held" >> '${JOURNAL}'
fi
if [ -e /proc/self/fd/3 ]; then
  echo "lock-fd=$(readlink /proc/self/fd/3)" >> '${JOURNAL}'
else
  echo "lock-fd=absent" >> '${JOURNAL}'
fi
if [ -f '${WRITE_GATE}' ]; then
  rm -f '${WRITE_GATE}'
  timeout ${FIFO_CHILD_BOUND_S} sh -c "echo parked > '${READY_FIFO}'" || exit 124
  timeout ${FIFO_CHILD_BOUND_S} head -n 1 '${GO_FIFO}' > /dev/null || exit 124
fi
# \$OTI_TEST_CRONTAB_WRITE puts the WRITE into the states a real crontab reaches, unset meaning the
# ordinary one so every test written before this knob behaves exactly as it did. \`drop\` is the
# state the write confirmation is about: stdin is consumed, EXIT 0 IS REPORTED, and nothing is installed — which
# is what an exit-status check alone cannot tell apart from a successful write.
case "\${OTI_TEST_CRONTAB_WRITE:-ok}" in
  ok)   cat > '${CRONTAB_FILE}' ;;
  drop) cat > /dev/null ;;
  *)    echo "unmodelled write mode" >&2; exit 1 ;;
esac
echo "write-end" >> '${JOURNAL}'
`)
chmodSync(join(HARNESS, 'crontab'), 0o755)
process.env.PATH = `${HARNESS}:${process.env.PATH ?? ''}`

function sh(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn('bash', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (c) => { stdout += String(c) })
    proc.stderr.on('data', (c) => { stderr += String(c) })
    // A harness helper that never returns would hang the whole file; bound it and say so.
    const bound = setTimeout(() => {
      stderr += `\n[sh() harness: no exit within 120000ms; killed the process group]\n`
      try { process.kill(-proc.pid!, 'SIGKILL') } catch { proc.kill('SIGKILL') }
    }, 120_000)
    proc.on('close', (code) => { clearTimeout(bound); resolve({ code, stdout, stderr }) })
  })
}

/**
 * HOW LONG A WAIT IS ALLOWED TO TAKE BEFORE IT IS A FAILURE RATHER THAN A HANDOFF.
 *
 * Not a rendezvous: every handoff in this file completes in single-digit milliseconds on
 * an idle box and in tens of them on a loaded one, so thirty seconds is three orders of magnitude of
 * headroom and is only ever reached when the thing being waited for is never going to happen. What
 * it buys is the DIRECTION of that outcome — a bounded wait fails THIS test with a sentence naming
 * what did not happen, while an unbounded one drains the event loop and takes the other hundred
 * tests in the file with it, reported as `cancelled` and not as `fail`.
 */
const WAIT_BOUND_MS = 30_000

/**
 * WAIT UNTIL A CHILD HAS EXITED — WHICH IS NOT THE SAME AS WAITING FOR ITS `exit` EVENT.
 *
 * THE CANCELLATION CASCADE, AND IT WAS A RACE THIS FILE COULD NOT SEE ITSELF LOSE.
 *
 * Four places here wrote `await new Promise((resolve) => child.on('exit', resolve))`. `exit` is
 * emitted ONCE. A child that has already been reaped by the time the listener is attached will never
 * emit it again — so the promise stays pending forever, and because nothing else is left holding the
 * event loop open, node's test runner reports
 *
 *     Promise resolution is still pending but the event loop has already resolved
 *
 * against the running test and marks EVERY remaining test in the file `cancelledByParent`.
 *
 * THE REPORTING TRAP, WHICH IS WHY IT SURVIVED A WHOLE SESSION AS "NOISE". Cancelled tests are not
 * failures. The suite prints `fail 0` and exits 1: measured on this branch, `# fail 0` with
 * `# cancelled 103`. Every summary anybody reads says the run is clean, and a hundred assertions
 * about crontab serialisation simply did not run.
 *
 * IT IS REACHED BY ORDINARY CONTENTION. `writeFile(GO_FIFO, …)` releases the parked child; whether
 * that child is reaped before or after the next statement runs depends on how many other test FILES
 * the runner has on the CPUs at that moment. Adding ONE unrelated test file to the repository was
 * enough to flip it — and it is fully deterministic under load: measured, three runs of this file
 * with six spinners on four cores cancelled on two of them, at the same test both times.
 *
 * SO THE WAIT IS ON THE CONDITION AND NOT ON THE EVENT. "Has this process exited" is answerable
 * without an event at all: `exitCode`/`signalCode` are non-null exactly when it has. A child that
 * beat us to it is answered immediately; one that has not yet exited is waited for; one that never
 * exits is killed and FAILS THIS TEST BY NAME.
 */
function awaitExit(child: ChildProcess, what: string): Promise<number | null> {
  // Already gone. The event will never come, and it does not need to: this is the question.
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode)
  return new Promise((resolve, reject) => {
    const bound = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(
        `${what} had not exited ${WAIT_BOUND_MS}ms after it was released. It has been killed so the `
        + 'run can continue; this is a failure of THIS test, not of the ones after it.',
      ))
    }, WAIT_BOUND_MS)
    child.on('exit', (code) => {
      clearTimeout(bound)
      resolve(code)
    })
  })
}

/**
 * Block until the parked child announces itself. A FIFO read, never a poll.
 *
 * BOUNDED, for the reason above. An announcement that never comes used to leave this
 * promise pending with an open read stream, and the failure it eventually produced was the same
 * whole-file cancellation — the parked child is the only thing that can write here, so if it died
 * before reaching its `echo` nothing else ever will.
 */
function awaitFifo(path: string, what = path): Promise<string> {
  // NEVER A BLOCKING open(2). The primary hang mechanism is a failure between "parked" and
  // "released": the child stays parked on its FIFO forever and nothing frees it (see rescueFifos and
  // the shell-side `timeout`s). A SECOND mechanism is that `createReadStream(fifo)` opens on a libuv
  // threadpool thread, and that open does not return until a writer exists; closing the stream does
  // not cancel it, so a writer that never arrives pins a thread and node will not exit. O_NONBLOCK
  // makes the open return at once and the wait a poll this function owns, and can abandon.
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
  const deadline = Date.now() + WAIT_BOUND_MS
  const buffer = Buffer.alloc(256)
  return new Promise((resolve, reject) => {
    const poll = () => {
      let n = 0
      try {
        n = readSync(fd, buffer, 0, buffer.length, null)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') {
          closeSync(fd)
          reject(error)
          return
        }
      }
      if (n > 0) {
        closeSync(fd)
        resolve(buffer.subarray(0, n).toString())
        return
      }
      if (Date.now() >= deadline) {
        closeSync(fd)
        reject(new Error(
          `nothing announced itself on ${what} within ${WAIT_BOUND_MS}ms, so the child that was `
          + 'supposed to park there never reached its announcement.',
        ))
        return
      }
      setTimeout(poll, 10)
    }
    poll()
  })
}

/**
 * Release a child parked on a FIFO read. Bounded and never a blocking open: `writeFile(fifo)` blocks
 * its threadpool thread until a reader exists (the second hang mechanism, after a failed test simply
 * leaving the child parked), so a parked child that had already died or timed out hung the process
 * there for good. O_NONBLOCK|O_WRONLY fails with ENXIO while nobody reads, so
 * this retries until the reader is there or WAIT_BOUND_MS passes, then fails by name.
 */
async function releaseFifo(path: string, what = path): Promise<void> {
  const deadline = Date.now() + WAIT_BOUND_MS
  for (;;) {
    try {
      const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK)
      try { writeSync(fd, 'go\n') } finally { closeSync(fd) }
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error
      if (Date.now() >= deadline) {
        throw new Error(`nobody was reading ${what} within ${WAIT_BOUND_MS}ms, so there was no parked child to release.`)
      }
      await new Promise((r) => setTimeout(r, 10))
    }
  }
}

/**
 * Free anything still parked on the shared FIFOs. Opening O_RDWR never blocks, counts as both a
 * reader (releasing a child blocked opening for write) and a writer (releasing one blocked reading),
 * so a test that failed between "parked" and "released" cannot leave a child, or the next test's
 * handoff, blocked on it.
 */
function rescueFifos(paths: readonly [string, string] = [READY_FIFO, GO_FIFO]): void {
  const [ready, go] = paths
  // READY is DRAINED, never written: a `go` left in it would be read as a false announcement by the
  // next test's awaitFifo. Opening O_RDWR releases a child blocked opening it for write.
  try {
    const fd = openSync(ready, fsConstants.O_RDWR | fsConstants.O_NONBLOCK)
    try { readSync(fd, Buffer.alloc(4096), 0, 4096, null) } catch { /* empty */ }
    closeSync(fd)
  } catch { /* the FIFO is gone with the harness */ }
  // GO is WRITTEN, which releases a child parked reading it.
  try {
    const fd = openSync(go, fsConstants.O_RDWR | fsConstants.O_NONBLOCK)
    try { writeSync(fd, 'go\n') } catch { /* buffer full or nobody left: nothing to free */ }
    closeSync(fd)
  } catch { /* the FIFO is gone with the harness */ }
}

/** Poll until `read()` matches, bounded; stdout 'data' events can lag a timer-poll under load. */
async function waitForMatch(read: () => string, pattern: RegExp, what: string): Promise<RegExpMatchArray> {
  const deadline = Date.now() + WAIT_BOUND_MS
  for (;;) {
    const m = read().match(pattern)
    if (m) return m
    if (Date.now() >= deadline) throw new Error(`${what} did not appear within ${WAIT_BOUND_MS}ms: ${read()}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

function crontabText(): string {
  return existsSync(CRONTAB_FILE) ? readFileSync(CRONTAB_FILE, 'utf8') : ''
}
/** Is the backup job actually scheduled? The only question the defect got wrong. */
function backupLineInstalled(): boolean {
  return /\$BASE_URL\/backup"/.test(crontabText())
}
function journal(): string[] {
  return existsSync(JOURNAL) ? readFileSync(JOURNAL, 'utf8').split('\n').filter(Boolean) : []
}

/**
 * Can an INDEPENDENT process take the crontab lock right now? Asked with `--timeout 0`, so the
 * answer is immediate and carries no timing assumption at all.
 */
async function lockIsFree(): Promise<boolean> {
  const { code } = await sh(`flock --exclusive --timeout 0 '${LOCK_FILE}' true`)
  return code === 0
}

// --- the committed settings, shared by both saves --------------------------

const store = new Map<string, string>([['public_app_url', 'https://ims.test']])

/** Resolved once the snapshot the barrier is armed for has been READ but not yet acted on. */
let snapshotTaken: Promise<void>
let announceSnapshot: () => void
/** The reconciliation parked at the barrier resumes when the test resolves this. */
let releaseBarrier: () => void
let barrier: Promise<void>
let barrierArmed = false
/** Every findMany that asked for the cron rows, in order — i.e. every SNAPSHOT. */
let snapshots: Array<{ lockHeldDuringRead: boolean; journalAtRead: string[] }> = []
/** Resolved when the Scheduled Jobs save has COMMITTED backups ON. */
let committedOn: Promise<void>
let announceCommittedOn: () => void

function isCronSnapshot(keys: string[]): boolean {
  return keys.includes('cron_backup_enabled')
}

const settingDelegate = {
  findMany: async ({ where }: { where: { key: { in: string[] } } }) => {
    const keys = where.key.in
    const rows = keys.filter((k) => store.has(k)).map((k) => ({ key: k, value: store.get(k)! }))
    if (!isCronSnapshot(keys)) return rows
    snapshots.push({ lockHeldDuringRead: !(await lockIsFree()), journalAtRead: journal() })
    if (barrierArmed) {
      barrierArmed = false
      announceSnapshot()
      await barrier
    }
    return rows
  },
  findUnique: async ({ where }: { where: { key: string } }) =>
    (store.has(where.key) ? { key: where.key, value: store.get(where.key)! } : null),
  upsert: async ({ where, create }: { where: { key: string }; create: { key: string; value: string } }) => {
    store.set(where.key, create.value)
    if (where.key === 'cron_backup_enabled' && create.value === 'true') announceCommittedOn?.()
    return { key: where.key, value: create.value }
  },
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: settingDelegate,
      $transaction: async (arg: unknown) => {
        if (typeof arg !== 'function') return Promise.all(arg as unknown[])
        return (arg as (tx: { setting: typeof settingDelegate }) => Promise<unknown>)({ setting: settingDelegate })
      },
    },
  },
})

mock.module('@/lib/auth/server', {
  namedExports: {
    requireAuth: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requireAdmin: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requireFreshAdmin: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    freshAuthFailureResult: () => null,
  },
})

mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })

/** ONE registered job, so "is the backup line present?" is the whole of the crontab's content. */
mock.module('@/lib/cron-jobs', {
  namedExports: {
    getAllCronJobs: () => [{
      slug: 'backup',
      settingKey: 'backup',
      module: 'system',
      moduleLabel: 'System',
      label: 'Database Backup',
      description: 'Scheduled database backup.',
      defaultSchedule: '0 1 * * *',
      defaultEnabled: false,
      legacyEnabledKey: 'backup_schedule_enabled',
    }],
    getCronJobsByModule: () => new Map(),
  },
})

// --- fixture ---------------------------------------------------------------

const BACKUP_INPUT = { retentionDays: '30', maxCount: '10', autoUpload: 's3' }

async function saveBackup(enabled: boolean) {
  const { saveBackupScheduleSettings } = await import('@/app/actions/settings')
  return saveBackupScheduleSettings({ ...BACKUP_INPUT, enabled })
}

async function saveScheduledJobs(enabled: boolean) {
  const { saveCronJobSettings } = await import('@/app/actions/cron')
  return saveCronJobSettings([{ settingKey: 'backup', enabled, schedule: '0 1 * * *' }])
}

function armSnapshotBarrier() {
  barrier = new Promise<void>((resolve) => { releaseBarrier = resolve })
  snapshotTaken = new Promise<void>((resolve) => { announceSnapshot = resolve })
  barrierArmed = true
}

test.before(async () => {
  await sh(`mkfifo '${READY_FIFO}' '${GO_FIFO}'`)
})

test.beforeEach(() => {
  store.clear()
  store.set('public_app_url', 'https://ims.test')
  writeFileSync(CRONTAB_FILE, '# an operator line the app must preserve\n')
  writeFileSync(JOURNAL, '')
  rmSync(WRITE_GATE, { force: true })
  snapshots = []
  barrierArmed = false
  committedOn = new Promise<void>((resolve) => { announceCommittedOn = resolve })
  delete process.env.OTI_CRONTAB_LOCK_WAIT_MS
})

test.afterEach(() => {
  rescueFifos()
})

test.after(() => {
  rescueFifos()
  rmSync(HARNESS, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 1 + 4 — LOAD-BEARING: a write still in flight, and a second reconciliation queued behind it
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] a crontab write STILL IN FLIGHT keeps the exclusion, and the final crontab is the LATER COMMIT', async () => {
  // A is the Backup screen switching backups OFF. It reaches the settings snapshot first and parks.
  armSnapshotBarrier()
  const a = saveBackup(false)
  await snapshotTaken
  assert.equal(snapshots.length, 1, 'A has taken its snapshot and has not written yet')

  // B is the Scheduled Jobs screen switching backups ON. Its commit lands AFTER A's snapshot —
  // which is the whole hazard: A is now holding a reading that is out of date.
  const b = saveScheduledJobs(true)
  await committedOn
  assert.equal(store.get('cron_backup_enabled'), 'true', 'B has COMMITTED backups ON')
  assert.equal(snapshots.length, 1, 'and B cannot have re-read the settings: A holds the lock')

  // A's `crontab -` will now park MID-WRITE, which is the state round 21 could not survive: the
  // holder had finished its own checks and the write was in another process.
  writeFileSync(WRITE_GATE, '')
  releaseBarrier()
  await awaitFifo(READY_FIFO)

  // THE ASSERTION ROUND 21 COULD NOT MAKE. The write is in flight right now, and the exclusion is
  // still there — an independent taker is refused, immediately.
  assert.equal(await lockIsFree(), false, 'the crontab lock must still be held while the child writes')
  assert.equal(snapshots.length, 1, 'so B still has not re-read the settings')

  await releaseFifo(GO_FIFO)
  const [aResult, bResult] = await Promise.all([a, b])

  // THE ASSERTION THE DEFECT FAILS. The last committed state says backups are ON, so a scheduled
  // invocation must exist. Unserialized, A's stale snapshot writes last and removes the line while
  // both screens say Saved.
  assert.equal(store.get('cron_backup_enabled'), 'true', 'the last commit is backups ON')
  assert.ok(backupLineInstalled(), 'the crontab must schedule the backup the committed rows enable')
  assert.match(crontabText(), /an operator line the app must preserve/, 'and unmanaged lines survive')

  assert.deepEqual(aResult, { status: 'saved' })
  assert.deepEqual(bResult, { status: 'saved' })

  // The two writes did not overlap, and the shim saw the exclusion from inside both of them.
  const lines = journal()
  assert.deepEqual(
    lines.filter((l) => l === 'write-start' || l === 'write-end'),
    ['write-start', 'write-end', 'write-start', 'write-end'],
    'the two crontab writes must not interleave',
  )
  assert.equal(lines.filter((l) => l === 'exclusion-held').length, 2)
  assert.equal(lines.filter((l) => l === 'exclusion-absent').length, 0)

  // 4 — and B's SNAPSHOT is what makes the outcome right: it was taken inside the lock, AFTER A's
  // write had completed, so it read the committed ON rather than anything staler.
  assert.equal(snapshots.length, 2)
  assert.deepEqual(snapshots.map((s) => s.lockHeldDuringRead), [true, true],
    'every settings snapshot must be read while the reconciliation lock is held')
  assert.ok(snapshots[1].journalAtRead.includes('write-end'),
    "B re-read the settings only after A's crontab write had finished — a lock covering only the "
    + 'write would have let B read before A wrote and still lose to it')
})

// ---------------------------------------------------------------------------
// 2 — LOAD-BEARING: the lock outlives the holding process's release
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] the crontab child inherits the lock descriptor, so the exclusion survives the holder releasing it', async () => {
  // The write records what it can see of the lock from inside itself. This is the property that
  // replaces round 21's "re-verify after the write": there is nothing to re-verify, because the
  // kernel will not release an flock while a duplicate of its descriptor is open in the child.
  await saveBackup(true)

  const lines = journal()
  assert.ok(lines.includes('exclusion-held'), 'the write ran while the exclusion was held')
  assert.ok(
    lines.some((l) => l === `lock-fd=${LOCK_FILE}`),
    `the crontab child must be handed the lock file as fd 3 (saw: ${lines.filter((l) => l.startsWith('lock-fd=')).join(', ')})`,
  )

  // And the same thing proved directly: hold the lock, hand the descriptor to a child, let the
  // HOLDER release — the lock is still not takeable until the child exits.
  const { withCrontabReconcileLock } = await import('@/lib/crontab-reconcile-lock')
  let child: ReturnType<typeof spawn> | null = null
  const outcome = await withCrontabReconcileLock(async (lock) => {
    child = spawn('bash', ['-c', `timeout ${FIFO_CHILD_BOUND_S} head -n 1 '${GO_FIFO}' > /dev/null || exit 124`], {
      stdio: ['ignore', 'ignore', 'ignore', lock.fd],
    })
    return 'spawned'
  })
  assert.deepEqual(outcome, { locked: true, result: 'spawned' })
  // withCrontabReconcileLock has returned, so this process has closed its descriptor.
  assert.equal(await lockIsFree(), false,
    'the lock must still be held by the child that inherited the descriptor')

  await releaseFifo(GO_FIFO)
  await awaitExit(child!, 'the child holding the inherited lock descriptor')
  assert.equal(await lockIsFree(), true, 'and it is released once that child exits')
})

// ---------------------------------------------------------------------------
// 3 — LOAD-BEARING: the installer is in the same protocol, in both directions
// ---------------------------------------------------------------------------

const INSTALL_SH = readFileSync(join(REPO_ROOT, 'scripts/install.sh'), 'utf8')
const DEPLOY_SH = readFileSync(join(REPO_ROOT, 'scripts/deploy.sh'), 'utf8')
const UPDATE_SH = readFileSync(join(REPO_ROOT, 'scripts/update.sh'), 'utf8')
const CRONTAB_LOCK_LIB = join(REPO_ROOT, 'scripts/lib/crontab-lock.sh')
const CRONTAB_LOCK_LIB_SRC = readFileSync(CRONTAB_LOCK_LIB, 'utf8')
/**
 * the crontab lock is now prepared beneath the ROOT-OWNED cutover namespace, and the
 * walk, the descriptor check and the "is this a directory only this run may write" question all live
 * in this library. `prepare_crontab_lock` REFUSES if they are not defined, so every probe here
 * sources both files, exactly as the three entrypoints do.
 */
const CUTOVER_NAMESPACE_LIB = join(REPO_ROOT, 'scripts/lib/cutover-namespace.sh')
const CUTOVER_NAMESPACE_LIB_SRC = readFileSync(CUTOVER_NAMESPACE_LIB, 'utf8')
const SHELL_ENTRYPOINTS: Array<[string, string]> = [
  ['scripts/install.sh', INSTALL_SH],
  ['scripts/deploy.sh', DEPLOY_SH],
  ['scripts/update.sh', UPDATE_SH],
]

/**
 * A probe that takes the crontab lock EXACTLY the way the shipped entrypoints take it: by sourcing
 * scripts/lib/crontab-lock.sh and calling `with_crontab_lock`. Nothing about the acquisition is
 * retyped here, so removing or weakening the helper breaks these tests rather than passing quietly.
 *
 * It replaces a probe that lifted `exec 9<…` / `flock … 9` out of scripts/install.sh by regexp.
 * Those two lines are gone — the acquisition moved into the library, partly because fd 9
 * is where all three entrypoints hold the SHARED CUTOVER lock and `exec 9<` was silently releasing
 * it.
 *
 * AND IT NOW REPORTS THE WAIT THE LIBRARY ACTUALLY RESOLVED, because the one this file
 * asked for was not the one it got.
 *
 * The conflict test below asked for `IMS_CRONTAB_LOCK_WAIT_SECONDS=0` and its comment said
 * "`--timeout 0`: an immediate, deterministic answer about a lock that is definitely held". The
 * shipped library rejects a non-positive wait — deliberately, and the application applies the same
 * rule to `OTI_CRONTAB_LOCK_WAIT_MS`, where `'0'` is one of the unusable overrides an existing test
 * here enumerates — and substitutes its 60-second constant. So the test spent SIXTY SECONDS of wall
 * clock on a `flock` that was always going to expire, in the single slowest file in the suite,
 * while claiming to spend none.
 *
 * That is what makes it a rendezvous rather than an assertion: a wait nobody asked for, whose length
 * is invisible at the call site, and which is the file's whole runtime. Echoing the RESOLVED value
 * turns the substitution into a failed assertion — a sentence about the wait — instead of a minute.
 */
function shellLockProbe(body: string, waitSeconds: number): string {
  return `set -u
die() { echo "DIE: $*" >&2; exit 1; }
warn() { echo "WARN: $*" >&2; }
# THE ACCOUNT THIS HARNESS CAN ACTUALLY BECOME. prepare_crontab_lock now asks
# whether \${APP_USER} can OPEN the lock, by attempting it as that account. A harness that is
# not root cannot become another account at all, and the shipped helper reads that as "the
# question could not be asked" and REFUSES -- correctly. So the harness names ITSELF, which is
# the same escape hatch deploy.sh's as_app_user() and install.sh's run_as_user() rely on: the
# probe then answers with this account's own access(2), which is the real question.
APP_USER="$(id -un)"
CUTOVER_ROOT_DIR='${CUTOVER_ROOT}'
# THE ONE STEP AN UNPRIVILEGED HARNESS CANNOT PERFORM, recorded instead of performed. Everything
# else below is the shipped code: the walk, the lstat post-conditions, the O_CREAT|O_EXCL create,
# the pinned open and the descriptor check all run for real.
chown() { echo "CHOWN=$*"; }
IMS_CRONTAB_LOCK_WAIT_SECONDS=${waitSeconds}
source '${CRONTAB_LOCK_LIB}'
source '${CUTOVER_NAMESPACE_LIB}'
echo "RESOLVED-WAIT=\${CRONTAB_LOCK_WAIT_SECONDS}"
# THE SHIPPED COMPOSITION AND THE SHIPPED PREPARATION, not two assignments beside them.
# The probe used to set CRONTAB_LOCK_DIR and CRONTAB_LOCK_FILE by hand, which meant it never
# exercised the relocation, the walk or the pin — and with the descriptor now opened by the
# preparation, an acquisition without one is refused, which is the point.
crontab_lock_paths "\${CUTOVER_ROOT_DIR}" '${LEGACY_STATE_DIR}'
echo "COMPOSED-FILE=\${CRONTAB_LOCK_FILE}"
prepare_crontab_lock
echo "PINNED-INODE=$(LC_ALL=C stat -L -c '%d:%i' "/proc/self/fd/\${CRONTAB_LOCK_FD}")"
probe_body() {
${body}
}
rc=0
with_crontab_lock probe_body || rc=$?
exit "$rc"`
}


/**
 * THE LOCK, COMPOSED AND PREPARED THE WAY THE THREE ENTRYPOINTS DO IT.
 *
 * Every program in this file that calls `with_crontab_lock` used to set `CRONTAB_LOCK_DIR` and
 * `CRONTAB_LOCK_FILE` by hand, which meant none of them exercised the composition, the walk or the
 * pin — and, since the descriptor is now opened by the preparation and `with_crontab_lock` REFUSES
 * without one, none of them would run at all. These lines are the entrypoints' own two statements:
 * `crontab_lock_paths <root-owned namespace> <pre-relocation state dir>` and
 * `prepare_crontab_lock`. They go LAST in a program, because the preparation calls `die` and the
 * programs define it part-way down.
 *
 * `chown` IS THE ONE STEP AN UNPRIVILEGED HARNESS CANNOT PERFORM and is stubbed; everything else —
 * the plain `mkdir` walk, the `cd -P` and `..` landing proofs, the lstat post-conditions, the
 * O_CREAT|O_EXCL create, the pinned open and the descriptor identity check — runs for real. The
 * ownership half is measured where it can be, in sections 13-16, which record every `chown` and
 * assert each is `--no-dereference`.
 *
 * THE PRE-RELOCATION DIRECTORY IS LEFT EMPTY, so `prepare_legacy_crontab_lock()` takes no second
 * lock and what these programs measure is the canonical exclusion alone. The bridge has its own
 * tests in section 9c.
 */
function shellLockPreparationLines(): string[] {
  return [
    `CUTOVER_ROOT_DIR='${CUTOVER_ROOT}'`,
    `source '${CUTOVER_NAMESPACE_LIB}'`,
    'chown() { :; }',
    // AND THE OTHER STEP AN UNPRIVILEGED HARNESS CANNOT PERFORM. Step 6 of the
    // preparation asks whether ${APP_USER} can OPEN the lock by attempting it AS that account, and
    // these programs deliberately keep APP_USER=appuser because they hand it to `crontab -u` and the
    // shim and three assertions below name it. A harness that is not root cannot become `appuser`,
    // and the shipped helper reads "I could not ask" as a REFUSAL — correctly — so it is stubbed
    // here, on exactly the same footing as `chown`.
    //
    // THAT IS NOT A HOLE IN THE COVERAGE, and this is where to check it rather than take it: the
    // probe has its own tests in section 9e, which run the SHIPPED helper with ${APP_USER} named as
    // the harness's own account so the self branch answers with a real access(2), plus a source rule
    // that the decision is not made from mode bits, plus a root-only rig for the ACL case. What
    // these programs are about is the fence/unfence read-modify-write, and a preparation that
    // refused here would measure none of it.
    'app_user_can_open() { return 0; }',
    'crontab_lock_paths "${CUTOVER_ROOT_DIR}" ' + `'${LEGACY_STATE_DIR}'`,
    'prepare_crontab_lock',
  ]
}

/** `flock --conflict-exit-code` is not used by the shell helper; it reports conflicts as 75. */
const SHELL_LOCK_CONFLICT = 75

/**
 * THE SHORTEST WAIT THE SHIPPED LIBRARY HONOURS.
 *
 * ONE, not ZERO. `flock --timeout` is in seconds, and `scripts/lib/crontab-lock.sh`
 * refuses a non-positive wait and substitutes its 60-second constant — so zero is not "no wait", it
 * is the longest wait in the file. One second is the smallest value that means what the call site
 * says it means, and the refusal below is guaranteed to arrive at it rather than to race for it: the
 * application holds the lock across the WHOLE of the probe's lifetime, so the expiry is the
 * assertion and not a timing hope.
 */
const SHELL_LOCK_WAIT_SECONDS = 1

test('[crontab-lock-fence] a SHELL ENTRYPOINT cannot take the crontab lock while the application holds it', async () => {
  const probe = shellLockProbe('  echo ACQUIRED', SHELL_LOCK_WAIT_SECONDS)

  const { withCrontabReconcileLock } = await import('@/lib/crontab-reconcile-lock')
  const outcome = await withCrontabReconcileLock(async () => sh(probe))
  assert.equal(outcome.locked, true)
  const result = outcome.locked === true ? outcome.result : null
  assert.equal(result!.code, SHELL_LOCK_CONFLICT,
    'with_crontab_lock must report a conflict, not run the body, while a reconciliation holds the lock')
  assert.doesNotMatch(result!.stdout, /ACQUIRED/,
    'and the body must not have run: a shell writer that proceeds without the lock IS the defect')
  // AND THE WAIT IT ACTUALLY USED IS THE ONE THIS TEST ASKED FOR. Without this the
  // library can silently substitute its own constant and the only symptom is that the suite takes a
  // minute longer, which is not a symptom anybody reads. It is asserted on BOTH probes below,
  // because the second is the one whose wait would otherwise be unobserved entirely.
  assert.match(result!.stdout, new RegExp(`^RESOLVED-WAIT=${SHELL_LOCK_WAIT_SECONDS}$`, 'm'),
    `with_crontab_lock must wait the ${SHELL_LOCK_WAIT_SECONDS}s it was given, not fall back to its `
    + `own constant: ${JSON.stringify(result!.stdout)}`)

  // …and granted the moment it is free, so this is exclusion and not a broken command.
  const after = await sh(probe)
  assert.equal(after.code, 0)
  assert.match(after.stdout, /ACQUIRED/)
  assert.match(after.stdout, new RegExp(`^RESOLVED-WAIT=${SHELL_LOCK_WAIT_SECONDS}$`, 'm'))
})

test('[crontab-lock-fence] an APPLICATION reconciliation is refused while a SHELL ENTRYPOINT holds the crontab lock', async () => {
  const holder = spawn('bash', ['-c', shellLockProbe(
    `  timeout ${FIFO_CHILD_BOUND_S} sh -c "echo held > '${READY_FIFO}'" || exit 124\n  timeout ${FIFO_CHILD_BOUND_S} head -n 1 '${GO_FIFO}' > /dev/null || exit 124`, 30)],
  { stdio: ['ignore', 'ignore', 'pipe'] })
  await awaitFifo(READY_FIFO)
  assert.equal(await lockIsFree(), false, 'the shell entrypoint holds the lock')

  // The wait is bounded, and here it is deliberately short: the assertion is that it EXPIRES.
  process.env.OTI_CRONTAB_LOCK_WAIT_MS = '50'
  const before = crontabText()
  const result = await saveBackup(true)

  assert.equal(crontabText(), before,
    'no application reconciliation may rewrite the crontab while a shell entrypoint is inside its own read-modify-write')
  assert.equal(snapshots.length, 0, 'and it must not even snapshot the settings')
  assert.equal(result.status, 'post-commit-failed')
  assert.equal(result.status === 'post-commit-failed' && result.step, 'scheduler')
  assert.match(result.status === 'post-commit-failed' ? result.error : '', /Another crontab reconciliation is still running/)

  await releaseFifo(GO_FIFO)
  await awaitExit(holder, 'the shell entrypoint holding the crontab lock')

  // Once the entrypoint is out, the application reconciles normally — the refusal was the
  // exclusion, not a broken path.
  delete process.env.OTI_CRONTAB_LOCK_WAIT_MS
  assert.deepEqual(await saveBackup(true), { status: 'saved' })
  assert.ok(backupLineInstalled())
})

// ---------------------------------------------------------------------------
// 5 - 7 — the ordinary case, and the lock module's own contract
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] an ordinary single save still reconciles, and the lock does not leak', async () => {
  const result = await saveBackup(true)

  assert.deepEqual(result, { status: 'saved' })
  assert.ok(backupLineInstalled(), 'the switch still reaches the crontab')
  assert.equal(await lockIsFree(), true, 'released, so the next save is not queued behind a leak')

  // Switching back off removes the line again — the exclusion did not freeze the artefact.
  await saveBackup(false)
  assert.equal(backupLineInstalled(), false)
  assert.equal(await lockIsFree(), true)
})

test('[crontab-lock-fence] the reconciliation wait is bounded and outlasts the crontab execs it queues behind', async () => {
  const { CRONTAB_RECONCILE_LOCK_WAIT_MS, crontabReconcileLockWaitMs } =
    await import('@/lib/crontab-reconcile-lock')

  assert.ok(CRONTAB_RECONCILE_LOCK_WAIT_MS > 10_000,
    'the wait must outlast the two 5s crontab execs it queues behind, or a legitimate queue expires')
  assert.equal(crontabReconcileLockWaitMs(), CRONTAB_RECONCILE_LOCK_WAIT_MS)
  for (const bad of ['', '  ', 'soon', '0', '-5', 'NaN']) {
    process.env.OTI_CRONTAB_LOCK_WAIT_MS = bad
    assert.equal(crontabReconcileLockWaitMs(), CRONTAB_RECONCILE_LOCK_WAIT_MS,
      `an unusable override (${JSON.stringify(bad)}) must fall back to the bound, never to no bound`)
  }
  process.env.OTI_CRONTAB_LOCK_WAIT_MS = '250'
  assert.equal(crontabReconcileLockWaitMs(), 250)
  delete process.env.OTI_CRONTAB_LOCK_WAIT_MS
})

test('[crontab-lock-fence] the lock is released when the reconciliation throws', async () => {
  const { withCrontabReconcileLock } = await import('@/lib/crontab-reconcile-lock')
  const boom = new Error('the crontab work exploded')

  await assert.rejects(
    withCrontabReconcileLock(async () => { throw boom }),
    (error: unknown) => error === boom,
    'a throw from the critical section propagates — it is not classified as "could not lock"',
  )
  assert.equal(await lockIsFree(), true, 'and the lock is released, or every later reconciliation wedges')
})

test('[crontab-lock-fence] an acquisition FAILURE is returned as an outcome, not thrown at a post-commit caller', async () => {
  const { withCrontabReconcileLock, crontabReconcileLockPath } = await import('@/lib/crontab-reconcile-lock')
  // A SHARED LOCATION WHOSE LOCK FILE CANNOT BE BROUGHT INTO BEING. The interesting
  // failure is no longer "the state directory is unwritable": the lock is derived from a root-owned
  // namespace, so the reachable one is a lock DIRECTORY that is there — which is what makes this the
  // shared branch — with no lock file in it and no permission to create one. That is exactly what an
  // installed host looks like if the root-side preparation never ran: `openLockFile`'s `mkdir` is a
  // no-op, its write open is EACCES and its read-only fallback is ENOENT.
  const sealedRoot = join(HARNESS, 'sealed-namespace')
  const sealedLocks = join(sealedRoot, CRONTAB_LOCK_DIRNAME_EXPECTED)
  mkdirSync(sealedLocks, { recursive: true })
  chmodSync(sealedLocks, 0o555)
  process.env.OTI_CUTOVER_STATE_ROOT = sealedRoot
  try {
    // PRECONDITION, DERIVED: this really is the shared branch, and it really names a file that is
    // not there. Without both, the refusal below could be about the fallback instead.
    const located = crontabReconcileLockPath()
    assert.equal(located.ok, true)
    assert.equal(located.ok === true ? located.source : null, 'shared',
      'the sealed namespace must be taken as the SHARED location — it exists and is a directory')
    assert.equal(existsSync(located.ok === true ? located.path : ''), false,
      'and the lock file inside it must genuinely not exist yet')

    const outcome = await withCrontabReconcileLock(async () => 'ran')
    assert.equal(outcome.locked, false)
    assert.match(outcome.locked === false ? outcome.error : '', /Could not open the crontab reconciliation lock file/)
    assert.match(outcome.locked === false ? outcome.error : '', /derived from the shared source/,
      'and the refusal must name WHICH of the four sources it derived, so an operator is not left '
      + 'guessing which directory to look at')
  } finally {
    process.env.OTI_CUTOVER_STATE_ROOT = CUTOVER_ROOT
    chmodSync(sealedLocks, 0o755)
  }
})

test('[crontab-lock-fence] a lock file REPLACED mid-wait does not leave the reconciliation holding an orphaned inode', async () => {
  // The one genuine hazard of a file lock: the exclusion lives on the INODE, so a lock file
  // replaced while a waiter is queued leaves that waiter holding a lock nobody else will ever open
  // — and believing it is alone. Nothing in this repository removes the file (the installer
  // `touch`es it precisely so the inode survives a re-run), but "nothing does" is what every one of
  // these findings has been about.
  const holder = spawn('bash', ['-c', shellLockProbe(
    `  timeout ${FIFO_CHILD_BOUND_S} sh -c "echo held > '${READY_FIFO}'" || exit 124\n  timeout ${FIFO_CHILD_BOUND_S} head -n 1 '${GO_FIFO}' > /dev/null || exit 124`, 30)],
  { stdio: ['ignore', 'ignore', 'pipe'] })
  await awaitFifo(READY_FIFO)

  const { withCrontabReconcileLock } = await import('@/lib/crontab-reconcile-lock')
  // NOT awaited: the acquisition opens the lock file and spawns its `flock` waiter synchronously,
  // before its first suspension point, so by the time this statement returns the waiter is queued
  // on the ORIGINAL inode. That is what makes the replacement below deterministic rather than a race.
  let insideProbe: boolean | null = null
  const pending = withCrontabReconcileLock(async () => {
    // THE ASSERTION. While this callback runs, an independent taker of the lock FILE must be
    // refused. If the acquisition kept the descriptor it opened before the replacement, it is
    // holding an inode with no name and this probe succeeds — two writers, one crontab.
    insideProbe = await lockIsFree()
    return 'held'
  })

  await sh(`mv '${LOCK_FILE}' '${LOCK_FILE}.replaced' && touch '${LOCK_FILE}'`)
  await releaseFifo(GO_FIFO)
  await awaitExit(holder, 'the shell entrypoint queued ahead of the replaced lock file')
  await pending

  assert.equal(insideProbe, false,
    'the reconciliation must hold the lock on the file at the configured path, not on a replaced inode')
  rmSync(`${LOCK_FILE}.replaced`, { force: true })
})

test('[crontab-lock-fence] a SYMLINK at the lock path, pointing at a lock file, is refused as the shell side refuses it', async () => {
  const { withCrontabReconcileLock } = await import('@/lib/crontab-reconcile-lock')
  const target = `${LOCK_FILE}.target`
  rmSync(target, { force: true })
  writeFileSync(target, '')
  rmSync(LOCK_FILE, { force: true })
  symlinkSync(target, LOCK_FILE)
  try {
    let entered = false
    const outcome = await withCrontabReconcileLock(async () => { entered = true })
    assert.equal(entered, false, 'the reconciliation must not run behind a lock reached through a link')
    assert.equal(outcome.locked, false)
    assert.match(outcome.locked ? '' : outcome.error, /is a symbolic link or is being replaced/)
  } finally {
    rmSync(LOCK_FILE, { force: true })
    rmSync(target, { force: true })
    writeFileSync(LOCK_FILE, '')
  }
})

test('[crontab-lock-fence] a SECOND preparation in one process is refused, and the first descriptor survives', async () => {
  for (const second of ['prepare_crontab_lock', 'prepare_legacy_crontab_lock']) {
    const root = join(HARNESS, `twice-${second}`)
    const legacyDir = join(root, 'legacy-state', CRONTAB_LOCK_DIRNAME_EXPECTED)
    await sh(`rm -rf '${root}' && mkdir -p '${preparerLockDir(root)}' '${legacyDir}'`
      + ` && chmod 0755 '${root}' '${root}/state' '${preparerLockDir(root)}' '${root}/legacy-state' '${legacyDir}'`
      + ` && : > '${join(legacyDir, '.crontab-reconcile.lock')}' && chmod 0644 '${join(legacyDir, '.crontab-reconcile.lock')}'`)
    const run = await runInstallerPreparer(root, {
      after: [
        'echo "FIRST=${CRONTAB_LOCK_FD}/${CRONTAB_LEGACY_LOCK_FD}"',
        'trap \'echo "AT-EXIT=${CRONTAB_LOCK_FD}/${CRONTAB_LEGACY_LOCK_FD}"\' EXIT',
        second,
        'echo SECOND-RETURNED',
      ],
    })
    const first = run.stdout.match(/^FIRST=(\d+\/\d+)$/m)
    assert.ok(first, `precondition: both locks were pinned: ${run.stdout}${run.stderr}`)
    assert.equal(run.code, 1, `${second}: ${run.stdout}${run.stderr}`)
    assert.doesNotMatch(run.stdout, /SECOND-RETURNED/)
    assert.match(run.stderr, new RegExp(`${second} was called a second time`))
    assert.match(run.stdout, new RegExp(`^AT-EXIT=${first[1]}$`, 'm'), 'and neither variable was overwritten')
  }
})

// ---------------------------------------------------------------------------
// 8 — EVERY writer of this crontab, in every language, participates
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// THE SHELL-SIDE CLASSIFIER, shared by the census and by the mutation control below.
//
// It exists as a function rather than as code inside one test precisely so that the negative
// control can run the SAME logic over a mutated source. A guard that is only ever asked about
// sources that satisfy it has not been shown to reject anything.
// ---------------------------------------------------------------------------
type ShellCrontabSite = { file: string; line: number; text: string }

/**
 * Every `crontab` INVOCATION in one shell source.
 *
 * `\s*` AFTER `^`, not before `crontab`: the original spelling required `crontab` to be the FIRST
 * CHARACTER of the line, so every indented bare invocation — which is what a call inside a shell
 * function looks like — was skipped by a test that calls itself a walk.
 *
 * A line beginning with a double quote is skipped, and that is not a loophole: those are the
 * continuation lines of `die`/`warn` messages, several of which QUOTE `crontab -u <user> <backup>`
 * as the by-hand recovery command an operator should run. Counting operator prose as a writer is
 * how round 25's allowlist came to carry entries for functions whose only `crontab` was in a
 * sentence. Every real invocation in these scripts is a command, and no command line in them
 * begins with a quote.
 */
function shellCrontabSitesIn(file: string, src: string): ShellCrontabSite[] {
  const sites: ShellCrontabSite[] = []
  src.split('\n').forEach((line, index) => {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('#') || trimmed.startsWith('"')) return
    if (!/(^\s*|[|;&({]\s*)crontab\b/.test(line)) return
    sites.push({ file, line: index + 1, text: line })
  })
  return sites
}

/**
 * Which shell function a line is inside. Classified by ENCLOSING FUNCTION rather than by file,
 * because that is the unit that either takes the lock or does not.
 */
function enclosingFunctionInSource(src: string[], line: number): string {
  for (let i = line - 1; i >= 0; i -= 1) {
    const opened = src[i].match(/^([a-zA-Z_][a-zA-Z0-9_]*)\(\) \{/)
    if (opened) return opened[1]
    if (i < line - 1 && /^\}/.test(src[i])) break   // left the previous function's body
  }
  return '(top level)'
}

function enclosingFunctionIn(file: string, line: number): string {
  return enclosingFunctionInSource(readFileSync(join(REPO_ROOT, file), 'utf8').split('\n'), line)
}

/**
 * THE RULE, applied. A scope is reported when either half fails:
 *
 *   • the crontab invocation is not inside a `*_locked` body at all — it is at top level, or in an
 *     ordinary function, which is where every one of round 25's fourteen exceptions sat; or
 *   • it IS in such a body, but that body has a caller which is not `with_crontab_lock`. A second
 *     entry point into a locked body is an unlocked writer wearing the name of a locked one, and
 *     it is the placement a file-keyed or count-keyed allowlist cannot see.
 */
function unlockedCrontabScopesIn(
  files: Array<[string, string]>,
  sites: ShellCrontabSite[],
  exempt: string[] = [],
): string[] {
  const sources = new Map(files)
  const bad = new Set<string>()
  for (const site of sites) {
    const raw = sources.get(site.file) ?? readFileSync(join(REPO_ROOT, site.file), 'utf8')
    const src = raw.split('\n')
    const fn = enclosingFunctionInSource(src, site.line)
    const scope = `${site.file}:${fn}`
    if (exempt.includes(scope)) continue
    if (!fn.endsWith('_locked')) { bad.add(scope); continue }
    const references = src.filter((l) => !l.trimStart().startsWith('#')
      && new RegExp(`(^|[^A-Za-z0-9_])${fn}([^A-Za-z0-9_]|$)`).test(l))
    const callers = references.filter((l) => !new RegExp(`^${fn}\\(\\) \\{`).test(l))
    if (callers.length === 0) { bad.add(scope); continue }
    if (!callers.every((l) => new RegExp(`^\\s*with_crontab_lock ${fn}([^A-Za-z0-9_]|$)`).test(l))) {
      bad.add(scope)
    }
  }
  return [...bad].sort()
}

test('[crontab-lock-fence] every crontab writer in the repository is inside the one exclusion protocol', () => {
  // A repository WALK, not a list: a seventh writer added anywhere under these roots shows up here
  // as a failure rather than as a quiet second protocol. Round 21's version of this test scanned
  // only TypeScript, which is exactly how the shell installer stayed outside the exclusion.
  const roots = ['lib', 'app', 'scripts', 'e2e']
  const codeWrites: string[] = []
  const codeReads: string[] = []
  const shellCrontab: Array<{ file: string; line: number; text: string }> = []
  let filesWalked = 0

  const walk = (dir: string) => {
    for (const entry of readdirSync(join(REPO_ROOT, dir))) {
      const rel = join(dir, entry)
      if (statSync(join(REPO_ROOT, rel)).isDirectory()) {
        if (entry === 'node_modules' || entry === 'generated' || entry.startsWith('.')) continue
        walk(rel)
        continue
      }
      const isCode = /\.(ts|tsx|mjs|js)$/.test(entry)
      const isShell = /\.(sh|bash)$/.test(entry)
      if (!isCode && !isShell) continue
      filesWalked += 1
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8')
      src.split('\n').forEach((line, index) => {
        if (isCode) {
          // Any child-process invocation of `crontab`, whatever the spawning function.
          const call = line.match(/\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\(\s*'crontab'/)
          if (!call) return
          if (/'-l'/.test(line)) codeReads.push(rel)
          else codeWrites.push(rel)
        }
      })
      // The shell side goes through the SHARED classifier, so the census and the mutation control
      // below are asking one question rather than two that happen to agree today.
      if (isShell) shellCrontab.push(...shellCrontabSitesIn(rel, src))
    }
  }
  roots.forEach(walk)

  // The walk must actually have reached the files, or every assertion below is vacuous.
  assert.ok(filesWalked > 200, `the walk must reach the source tree (walked ${filesWalked} files)`)
  assert.ok(shellCrontab.length > 0, 'the walk must reach the shell writer')

  // --- writer 1: the application, in TypeScript ---
  assert.deepEqual([...new Set(codeWrites)], ['lib/crontab-reconcile.ts'],
    'the only code that WRITES the crontab is the reconciliation; a new one must join the lock and be listed here')
  assert.deepEqual([...new Set(codeReads)], ['lib/crontab-reconcile.ts'])

  const reconcile = readFileSync(join(REPO_ROOT, 'lib/crontab-reconcile.ts'), 'utf8')
  assert.match(reconcile, /withCrontabReconcileLock\(applyCrontabFromSettings\)/,
    'reconcileCrontab must run the snapshot-and-write under the lock')
  assert.match(reconcile, /spawn\('crontab', \['-'\], \{ stdio: \['pipe', 'ignore', 'pipe', lockFd\] \}\)/,
    'the crontab child must inherit the lock descriptor — execFile drops stdio and would end the exclusion at this process')
  assert.doesNotMatch(reconcile, /export (async )?function applyCrontabFromSettings/,
    'the unlocked read-modify-write must not be reachable from outside this module')

  // The six server actions need no wrapper each precisely because the lock is inside the
  // reconciliation. Listed so that a caller added elsewhere shows up as a miss.
  const CALLERS: Array<[string, string[]]> = [
    ['app/actions/settings.ts', ['savePublicAppUrl', 'saveBackupScheduleSettings', 'saveIntegrationPluginState']],
    ['app/actions/cron.ts', ['syncCrontab', 'saveCronJobSettings']],
    ['app/actions/onboarding.ts', ['saveOnboardingPluginState']],
  ]
  let callSites = 0
  for (const [file, actions] of CALLERS) {
    const src = readFileSync(join(REPO_ROOT, file), 'utf8')
    for (const action of actions) {
      assert.match(src, new RegExp(`function ${action}\\b`), `${file}: ${action} has moved or been renamed`)
    }
    assert.doesNotMatch(src, /applyCrontabFromSettings/, `${file} must go through reconcileCrontab`)
    callSites += (src.match(/reconcileCrontab\(\)/g) ?? []).length
  }
  assert.equal(callSites, 6, 'six call sites — if this changed, the new caller must be listed above')

  // --- writer 2 and beyond: the three shell entrypoints ---
  //
  // ROUND 25 LISTED FOURTEEN EXCEPTIONS HERE AND CALLED IT A CENSUS. install.sh had the flock;
  // deploy.sh and update.sh fenced, unfenced, adopted and unwound the SAME crontab with no
  // exclusion at all, and this test recorded that as an allowlist keyed by enclosing function —
  // `{'scripts/deploy.sh:fence_cron': 2, …}`, fourteen entries. An exclusion protocol with
  // fourteen declared exceptions is not an exclusion protocol, so they were closed, and what
  // stands here is a RULE rather than a list:
  //
  //   every shell crontab invocation sits in a body whose name ends `_locked`,
  //   and every one of those bodies is reachable ONLY through `with_crontab_lock`.
  //
  // A list would go on passing while a fifteenth writer was added to a file already on it. The
  // rule fails on the fifteenth, wherever it is put — and that is proved by mutation in
  // '[crontab-lock-fence] the census fails on a FIFTEENTH writer', below, which feeds it a source with
  // one added.
  // ONE EXEMPTION, NAMED HERE AND PAID FOR IMMEDIATELY BELOW.
  // scripts/lib/crontab-lock.sh:read_crontab_for is the shared READER all three entrypoints now go
  // through instead of `crontab -u … -l 2>/dev/null || true`. It is not a read-modify-write — it
  // never writes — and the bodies that do the modify-and-write half call it from inside their own
  // hold. An exemption is a hole unless both of those are asserted, so both are.
  //
  // A SECOND EXEMPTION, ON THE SAME TERMS.
  // scripts/lib/crontab-lock.sh:write_crontab_for is the shared WRITER all three entrypoints now go
  // through instead of a bare `printf … | crontab -`. It exists because `with_crontab_lock` runs
  // its body as `"$@" || rc=$?`, which suspends errexit for every line inside the body — so a
  // rejected write aborted nothing and the two sites that had no explicit check recorded a fence
  // that never happened. It never reads, it returns non-zero with a reason instead of relying on an
  // errexit that is not armed, and every caller of it sits inside a `*_locked` body. All three are
  // asserted below.
  const SHARED_READER = 'scripts/lib/crontab-lock.sh:read_crontab_for'
  const SHARED_WRITER = 'scripts/lib/crontab-lock.sh:write_crontab_for'
  const unlocked = unlockedCrontabScopesIn(SHELL_ENTRYPOINTS, shellCrontab, [SHARED_READER, SHARED_WRITER])
  assert.deepEqual(unlocked, [],
    'every shell crontab read-modify-write must sit in a `*_locked` body whose only caller is '
    + 'with_crontab_lock. These are not: ' + JSON.stringify(unlocked))

  // (i) the exempted body READS and does nothing else — one `crontab` invocation, and it is `-l`.
  const readerBody = shellFunctionFrom(CRONTAB_LOCK_LIB_SRC, 'read_crontab_for', 'scripts/lib/crontab-lock.sh')
  const readerCalls = readerBody.split('\n').filter((l) => /(^\s*|[|;&({]\s*)crontab\b/.test(l))
  assert.equal(readerCalls.length, 1,
    `the shared reader must invoke crontab exactly once: ${JSON.stringify(readerCalls)}`)
  assert.match(readerCalls[0], /crontab -u "\$\{user\}" -l /,
    'and that invocation must be a READ — a write here would be an unlocked write in a shared library')
  assert.ok(shellCrontab.some((site) => site.file === 'scripts/lib/crontab-lock.sh'),
    'not vacuous: the walk really did reach the shared reader, which is why it needs the exemption')

  // (iii) the second exempted body WRITES and does nothing else — one `crontab` invocation, and it
  // is the `-` that installs a schedule.
  const writerBody = shellFunctionFrom(CRONTAB_LOCK_LIB_SRC, 'write_crontab_for', 'scripts/lib/crontab-lock.sh')
  const writerCalls = writerBody.split('\n').filter((l) => /(^\s*|[|;&({]\s*)crontab\b/.test(l))
  assert.equal(writerCalls.length, 1,
    `the shared writer must invoke crontab exactly once: ${JSON.stringify(writerCalls)}`)
  assert.match(writerCalls[0], /\| crontab -u "\$\{user\}" - /,
    'and that invocation must be the WRITE — a read here would be a second reader outside the one '
    + 'that discriminates a failed read from an absent crontab')
  assert.match(writerBody, /\|\| rc=\$\?/,
    'and it must take the status itself, because the caller runs with errexit suspended')

  // (iv) …and every caller of it is inside a `*_locked` body, so the modify half and the write half
  // are still one critical section. This is the half a file-keyed exemption cannot see: moving the
  // write into a shared helper would otherwise let a NEW caller write from outside the lock while
  // this census went on reporting nothing unlocked.
  for (const [entrypoint, entrypointSrc] of SHELL_ENTRYPOINTS) {
    const lines = entrypointSrc.split('\n')
    const callers = lines
      .map((l, i) => [i + 1, l] as [number, string])
      .filter(([, l]) => !l.trimStart().startsWith('#') && /^\s*write_crontab_for\b/.test(l))
    assert.ok(callers.length > 0,
      `${entrypoint} must reach the crontab through the shared writer, or it has grown a second way in`)
    for (const [at] of callers) {
      assert.match(enclosingFunctionInSource(lines, at), /_locked$/,
        `${entrypoint}:${at} writes the crontab from outside a \`*_locked\` body`)
    }
  }

  // (ii) and every entrypoint that calls it, except the one pure QUERY, does so under the lock.
  const readerScopes = new Set<string>()
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    const lines = src.split('\n')
    lines.forEach((line, index) => {
      if (!/^\s*read_crontab_for /.test(line)) return
      readerScopes.add(`${name}:${enclosingFunctionInSource(lines, index + 1)}`)
    })
  }
  assert.ok(readerScopes.size >= 5,
    `the entrypoints must actually call the shared reader (found ${readerScopes.size} scopes)`)
  assert.deepEqual([...readerScopes].filter((scope) => !scope.endsWith('_locked')).sort(),
    ['scripts/install.sh:upgrade_in_place'],
    'the only crontab read outside a `*_locked` body is the installer asking whether there is an '
    + 'installation here at all — it modifies nothing, and it now refuses rather than guessing')

  // NOT VACUOUS: the walk found the bodies, in all three entrypoints, and each is where the
  // cutover fence and its unwind actually live.
  //
  // ASKED OF THE WRITER CALLS RATHER THAN OF `crontab` ITSELF. Until
  // this round each of these bodies invoked the client directly, so the invocation census reached
  // them. They now go through write_crontab_for, and a check that kept looking for `crontab` in
  // them would have started passing over an empty set — the walk would still run and still find
  // nothing to complain about, which is the shape of a guard that has quietly stopped guarding.
  const writerScopes = new Set<string>()
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    const lines = src.split('\n')
    lines.forEach((line, index) => {
      if (line.trimStart().startsWith('#') || !/^\s*write_crontab_for\b/.test(line)) return
      writerScopes.add(`${name}:${enclosingFunctionInSource(lines, index + 1)}`)
    })
  }
  for (const file of ['scripts/install.sh', 'scripts/deploy.sh', 'scripts/update.sh']) {
    for (const body of ['fence_cron_locked', 'unfence_cron_locked',
      'restore_cron_from_backup_locked', 'resume_restore_cron_locked']) {
      assert.ok(writerScopes.has(`${file}:${body}`),
        `${file} must still perform its crontab read-modify-write in ${body}() — if it was renamed `
        + 'or removed, this census no longer covers it')
    }
  }
  assert.ok(writerScopes.has('scripts/install.sh:bootstrap_managed_crontab_block_locked'),
    'the installer must still write its bootstrap block, and inside the lock')
  assert.deepEqual([...writerScopes].filter((scope) => !scope.endsWith('_locked')), [],
    'and nothing writes the crontab from outside a `*_locked` body')
  // `adopt_cron_fence_locked` no longer invokes `crontab` itself: it READS through the shared
  // reader and delegates the re-fence to fence_cron. So the census asks what
  // is still true of it — it is a `*_locked` body, with_crontab_lock is its only caller, and the
  // read it makes is the shared one rather than a private `2>/dev/null || true`.
  for (const file of ['scripts/deploy.sh', 'scripts/update.sh']) {
    const src = new Map(SHELL_ENTRYPOINTS).get(file)!
    const body = shellFunctionFrom(src, 'adopt_cron_fence_locked', file)
    assert.match(body, /^\s*read_crontab_for /m,
      `${file}: the adopted fence must establish what is in the crontab through the shared reader`)
    assert.doesNotMatch(body, /2>\/dev\/null \|\| true/,
      `${file}: and not by suppressing the read's own failure`)
    const references = src.split('\n').filter((l) => !l.trimStart().startsWith('#')
      && /(^|[^A-Za-z0-9_])adopt_cron_fence_locked([^A-Za-z0-9_]|$)/.test(l)
      && !/^adopt_cron_fence_locked\(\) \{/.test(l))
    assert.ok(references.length > 0, `${file}: adopt_cron_fence_locked must be called`)
    assert.ok(references.every((l) => /^\s*with_crontab_lock adopt_cron_fence_locked/.test(l)),
      `${file}: with_crontab_lock must be its only caller — ${JSON.stringify(references)}`)
  }

  // AND EVERY ENTRYPOINT JOINS THE PROTOCOL FROM THE SAME FILE. Three copies of an exclusion are
  // three exclusions; db-fence-protected.sh made the same argument about the fence script and this
  // is the same shape.
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    assert.match(src, /^source "\$\{IMS_SCRIPT_LIB_DIR\}\/crontab-lock\.sh" \|\| \{$/m,
      `${name} must source the shared crontab lock library, not restate the protocol`)
    assert.match(src, /^crontab_lock_paths "\$\{CUTOVER_ROOT_DIR\}" "\$\{(?:DATA_DIR|CUTOVER_STATE_DIR)\}"$/m,
      `${name} must compose its lock path through crontab_lock_paths(), from the ROOT-OWNED cutover `
      + 'namespace and with the pre-relocation state directory as its second argument, so the two components live '
      + 'in one place')
    assert.match(src, /^\s*prepare_crontab_lock$/m,
      `${name} must PREPARE the root-owned lock before it touches the crontab: on a host installed `
      + 'by a release older than this protocol the lock file does not exist yet')
    assert.doesNotMatch(src, /^\s*exec 9<"\$\{CRONTAB_LOCK_FILE\}"/m,
      `${name} must not open the crontab lock on fd 9: that is the descriptor acquire_cutover_lock `
      + 'holds the SHARED CUTOVER lock on, and re-opening it releases that lock')
  }

  // THE ONE PLACE A BODY MAY RUN WITHOUT THE LOCK, and it is in the library rather than at any
  // call site: --dry-run, which is documented to work unprivileged and whose crontab bodies all
  // return before any write.
  const dryRunBypasses = CRONTAB_LOCK_LIB_SRC.split('\n')
    .filter((l) => /CRONTAB_LOCK_DRY_RUN/.test(l) && !l.trim().startsWith('#'))
  assert.deepEqual(dryRunBypasses.map((l) => l.trim()),
    ['CRONTAB_LOCK_DRY_RUN=false', 'if ${CRONTAB_LOCK_DRY_RUN}; then'],
    'the dry-run bypass must be exactly one declaration and one branch, in the library')
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    const sets = src.split('\n').filter((l) => /^CRONTAB_LOCK_DRY_RUN=/.test(l))
    if (name === 'scripts/install.sh') {
      assert.deepEqual(sets, [],
        'scripts/install.sh has no --dry-run, so it must never raise the bypass')
    } else {
      assert.deepEqual(sets, ['CRONTAB_LOCK_DRY_RUN="${DRY_RUN}"'],
        `${name} must raise the bypass from its own DRY_RUN and from nothing else`)
    }
  }

  // THE INSTALLER'S BOOTSTRAP IS STILL GATED ON THE BUILD/LISTENER PROOF, and the gate is still
  // BEFORE the lock is taken rather than beside it.
  const installLines = INSTALL_SH.split('\n')
  const lineOf = (re: RegExp) => {
    const index = installLines.findIndex((l) => re.test(l))
    assert.notEqual(index, -1, `scripts/install.sh is missing: ${re}`)
    return index + 1
  }
  const guard = lineOf(/^\[\[ "\$\{APP_SERVICE_ON_NEW_BUILD:-false\}" == "true" \]\]/)
  const taken = lineOf(/^with_crontab_lock bootstrap_managed_crontab_block_locked/)
  assert.ok(guard < taken, 'the proof gate must precede the acquisition, not follow it')

  // The installer is a BOOTSTRAP: it must not overwrite a managed block the application owns,
  // because its schedules are defaults rather than the committed settings.
  assert.match(INSTALL_SH, /grep -qE '\^# --- OTI CRON START ---\[ \\t\\r\]\*\$'/,
    'the installer must skip its bootstrap block when the application already manages one')

  // And it must never replace the lock file, because the lock lives on the inode.
  assert.doesNotMatch(INSTALL_SH, /rm -f "\$\{CRONTAB_LOCK_FILE\}"/)

  // The lock file is prepared ONCE, by the library, and nothing else ever operates on any lock path
  // (r24). No `touch`/`chown`/`chmod` may sit on one ANYWHERE — in the library or in any of the
  // three entrypoints — because those three follow symlinks. Scanned across all four files.
  //
  // THE RELOCATION WIDENED THE OPERANDS THIS LOOKS FOR, and that is not cosmetic: the preparation now aims
  // at SINGLE COMPONENTS resolved against a pinned cwd (`.` and `${CRONTAB_LOCK_FILENAME}`), and the
  // pre-relocation location has its own pair of variables. A census that kept matching only
  // `${CRONTAB_LOCK_DIR}` and `${CRONTAB_LOCK_FILE}` would have come up EMPTY — and then passed,
  // because "no statement violates the rule" is trivially true of no statements. The roster below is
  // exact, so an empty result fails.
  const LOCK_OPERANDS = /\$\{CRONTAB_(?:LOCK|LEGACY_LOCK)_(?:DIR|FILE|DIRNAME|FILENAME)\}/
  const lockPathOperations = [['scripts/lib/crontab-lock.sh', CRONTAB_LOCK_LIB_SRC] as [string, string],
    ...SHELL_ENTRYPOINTS]
    .flatMap(([name, src]) => src.split('\n')
      .map((l, index) => ({ file: name, line: index + 1, text: l.trim() })))
    .filter(({ text }) => !text.startsWith('#')
      && LOCK_OPERANDS.test(text)
      && /^(touch|chmod|chown|install|ln|cp|mv|rm)\b/.test(text))
  assert.deepEqual(
    lockPathOperations.filter(({ text }) => !text.startsWith('chown -h root:root ')),
    [],
    'every root-side operation on a crontab lock path must be symlink-proof: only `chown -h` '
    + '(which never dereferences) is allowed, and touch/chmod are not',
  )
  assert.deepEqual(lockPathOperations.map(({ file, text }) => `${file}: ${text}`),
    ['scripts/lib/crontab-lock.sh: chown -h root:root "${CRONTAB_LOCK_FILENAME}"'],
    'exactly one: the lock FILE, named as a single component from the pinned directory. No '
    + 'entrypoint may have grown one of its own.')
  // AND THE DIRECTORY'S OWN, which names no variable at all because it is aimed at `.` — the inode
  // the walk left this shell standing in. It is asked of the lifted body rather than of the whole
  // file, so a `chown -h root:root .` somewhere else cannot satisfy it.
  const preparerChowns = withoutCommentsOrMessages(installerPreparer())
    .split('\n').map((l) => l.trim()).filter((l) => /^chown\b/.test(l))
  assert.deepEqual(preparerChowns,
    ['chown -h root:root .', 'chown -h root:root "${CRONTAB_LOCK_FILENAME}"'],
    'prepare_crontab_lock takes exactly two ownerships, both --no-dereference and both aimed at a '
    + 'single component of the directory it is standing in')
  // A `chown` COMMAND, not any word beginning with those five letters. The rule is that
  // no root-side ownership change may name the service account and a lock path in the same
  // statement; `chown_state_tree "${DATA_DIR}" "${APP_USER}" "${CRONTAB_LOCK_DIRNAME}" …` names both
  // and is the OPPOSITE of the defect — the lock name is its PRUNE argument, which is what keeps
  // the lock out of the walk. `\bchown\b` tells the two apart, because `_` is a word character, and
  // the prune's own correctness is asserted where it can be measured rather than spelled: see
  // tests/scripts/install-root-safe-writes.test.ts, which runs the shipped walk over a real tree
  // and requires the lock directory's ctime to be unchanged afterwards.
  for (const [name, src] of [['scripts/lib/crontab-lock.sh', CRONTAB_LOCK_LIB_SRC] as [string, string],
    ...SHELL_ENTRYPOINTS]) {
    assert.doesNotMatch(src, /\bchown\b[^\n]*\$\{APP_USER\}[^\n]*\$\{CRONTAB_LOCK_/,
      `${name}: the lock must never be handed to the service user — that is what made an installer `
      + 're-run a privilege-escalation primitive (r24 CRITICAL)')
    // NOT VACUOUS: the rule still fires on the statement it is about, appended to the same source.
    assert.match(`${src}\nchown "\${APP_USER}:\${APP_USER}" "\${CRONTAB_LOCK_DIR}"\n`,
      /\bchown\b[^\n]*\$\{APP_USER\}[^\n]*\$\{CRONTAB_LOCK_/,
      `${name}: the guard must still catch a real chown of the lock path`)
  }
  assert.ok(
    installLines.findIndex((l) => l === 'prepare_crontab_lock') < taken,
    'the lock must be prepared before the installer takes it — the installer no longer creates it '
    + 'there, and by then the service is already running',
  )
})

// ---------------------------------------------------------------------------
// 8b — the census is a RULE, not a list: it fails on the fifteenth writer
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] the census fails on a FIFTEENTH writer, wherever it is put', () => {
  // MUTATION, against the SAME classifier the census above runs. Round 25's version of this test
  // held a fourteen-entry allowlist keyed by file:function, which a new crontab call inside an
  // already-listed function satisfied silently. Three placements are tried, and each is the
  // natural one for a future edit to reach for.
  const placements: Array<[string, string]> = [
    // (a) a brand-new helper that does its own read-modify-write
    ['a new unlocked function',
      'sweep_cron() {\n  crontab -u "${APP_USER}" -l | grep -v foo | crontab -u "${APP_USER}" -\n}\n'],
    // (b) a line added at top level, outside every function
    ['a top-level write', '\ncrontab -u "${APP_USER}" /tmp/whatever\n'],
    // (c) a line added INSIDE a body that is already inside the protocol, but reached from a new
    //     wrapper of its own — the placement a file-keyed or count-keyed allowlist cannot see
    ['a second, unlocked caller of a locked body',
      'refence_cron() {\n  crontab -u "${APP_USER}" -l > /dev/null\n  fence_cron_locked\n}\n'],
  ]
  for (const [what, snippet] of placements) {
    const mutated = INSTALL_SH + '\n' + snippet
    const sites = shellCrontabSitesIn('scripts/install.sh', mutated)
    const unlocked = unlockedCrontabScopesIn([['scripts/install.sh', mutated]], sites)
    assert.notDeepEqual(unlocked, [],
      `the census must reject ${what}; it reported nothing unlocked`)
  }

  // CONTROL — the unmutated sources come back clean through the very same two functions, so the
  // three rejections above are the rule working and not a classifier that rejects everything.
  //
  // AND THE CONTROL MOVED, because the sites did. Round 29 counted
  // twelve-plus invocations in the entrypoints; there are now NONE. Every read goes through
  // read_crontab_for and every write through write_crontab_for, both in the shared library, so the
  // control has to walk the library too or it would assert over an empty set and pass on anything.
  const entrypointSites = SHELL_ENTRYPOINTS.flatMap(([name, src]) => shellCrontabSitesIn(name, src))
  assert.deepEqual(entrypointSites, [],
    'no entrypoint may invoke the crontab client directly: the reader discriminates a failed read '
    + 'from an absent crontab, and the writer takes a status the suspended errexit will not take '
    + `for it. These do: ${JSON.stringify(entrypointSites.map((x) => `${x.file}:${x.line}`))}`)

  const SHELL_SOURCES: Array<[string, string]> = [...SHELL_ENTRYPOINTS,
    ['scripts/lib/crontab-lock.sh', CRONTAB_LOCK_LIB_SRC]]
  const clean = SHELL_SOURCES.flatMap(([name, src]) => shellCrontabSitesIn(name, src))
  assert.equal(clean.length, 2,
    `the control must reach the real sites — the one reader and the one writer (found ${clean.length}: `
    + `${JSON.stringify(clean.map((x) => x.text.trim()))})`)
  assert.deepEqual(unlockedCrontabScopesIn(SHELL_SOURCES, clean,
    ['scripts/lib/crontab-lock.sh:read_crontab_for', 'scripts/lib/crontab-lock.sh:write_crontab_for']), [])
})

// ---------------------------------------------------------------------------
// 9 — the two writers RESOLVE the same file, beneath the ROOT-OWNED cutover namespace
//     (it was the systemd StateDirectory until this round, and that is the finding)
// ---------------------------------------------------------------------------

/**
 * Evaluate the installer's OWN definitions in a real bash, and print what they resolve to.
 *
 * Not a re-typed copy of the paths. The plain `NAME="…"` lines are lifted out of scripts/install.sh
 * by name; the lock paths are no longer literals there at all — the shared library took the two components
 * into scripts/lib/crontab-lock.sh so that three entrypoints could not each get them slightly wrong
 * — so this SOURCES that library and runs the installer's own lifted `crontab_lock_paths` call.
 * Renaming APP_NAME, repointing CUTOVER_ROOT_DIR or changing either component therefore moves what
 * these tests compare against, and a divergence shows up here instead of on an operator's box.
 */
const COMPOSED_LOCK_NAMES = ['CRONTAB_LOCK_DIR', 'CRONTAB_LOCK_FILE',
  'CRONTAB_LEGACY_LOCK_DIR', 'CRONTAB_LEGACY_LOCK_FILE']
async function installerResolves(names: string[]): Promise<Record<string, string>> {
  const defs = names.filter((name) => !COMPOSED_LOCK_NAMES.includes(name)).map((name) => {
    // APP_NAME, APP_DIR and DATA_DIR are protected publication constants and their
    // declarations begin `readonly`, so the line is resolved by scope rather than by an anchor on
    // the name — and shellConstant() refuses a script that assigns one of them twice, which a
    // `^NAME=` match would have taken the first of.
    return shellConstant(INSTALL_SH, name, 'scripts/install.sh')
  })
  const compose = INSTALL_SH.match(/^crontab_lock_paths "\$\{CUTOVER_ROOT_DIR\}" "\$\{DATA_DIR\}"$/m)
  assert.ok(compose, 'scripts/install.sh must compose its crontab lock path from ${CUTOVER_ROOT_DIR} '
    + '— the ROOT-OWNED cutover namespace, not the service-owned state directory — through the '
    + 'shared library, on one line, passing the pre-relocation state directory as the second '
    + 'argument so the rollout bridge has somewhere to reach')
  for (const needed of ['CUTOVER_ROOT_DIR', 'DATA_DIR']) {
    assert.ok(names.includes(needed),
      `${needed} is what the composition reads, so it has to be resolved alongside it`)
  }
  const prints = names.map((name) => `printf '%s=%s\\n' '${name}' "\${${name}}"`)
  const { code, stdout, stderr } = await sh(
    `set -eu\n${defs.join('\n')}\nsource '${CRONTAB_LOCK_LIB}'\n${compose![0]}\n${prints.join('\n')}`)
  assert.equal(code, 0, `the installer's own definitions must evaluate: ${stderr}`)
  const resolved: Record<string, string> = {}
  for (const line of stdout.split('\n').filter(Boolean)) {
    const eq = line.indexOf('=')
    resolved[line.slice(0, eq)] = line.slice(eq + 1)
  }
  assert.deepEqual(Object.keys(resolved).sort(), [...names].sort())
  return resolved
}

/** The location, or a failed assertion naming the refusal — never a silent `undefined`. */
function resolvedLockPath(
  located: { ok: true; path: string; source: string } | { ok: false; error: string },
  what: string,
): string {
  assert.equal(located.ok, true, `${what}: ${located.ok === false ? located.error : ''}`)
  return located.ok === true ? located.path : ''
}

test('[crontab-lock-fence] the application and the installer RESOLVE the same lock path, beneath the root-owned namespace', async () => {
  const {
    CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME, CRONTAB_RECONCILE_LOCK_ROOT,
    crontabReconcileLockPath,
  } = await import('@/lib/crontab-reconcile-lock')

  // --- what the INSTALLER locks, resolved by bash from the installer's own definitions ---
  const resolved = await installerResolves(
    ['APP_NAME', 'APP_DIR', 'DATA_DIR', 'CUTOVER_ROOT_DIR',
      'CRONTAB_LOCK_DIR', 'CRONTAB_LOCK_FILE', 'CRONTAB_LEGACY_LOCK_DIR', 'CRONTAB_LEGACY_LOCK_FILE'])
  const installerLock = resolved.CRONTAB_LOCK_FILE
  assert.ok(installerLock.startsWith('/'), `the installer's lock must be absolute: ${installerLock}`)

  // --- THE AGREEMENT, RESOLVED ON BOTH SIDES RATHER THAN COMPARED BY BASENAME ---
  // The anchor is the one piece each side states for itself: `readonly CUTOVER_ROOT_DIR=` in every
  // entrypoint, `CRONTAB_RECONCILE_LOCK_ROOT` in the module. If either moved, the two parties would
  // compose different pathnames — and because BOTH would still resolve without error, nothing but
  // this assertion would notice.
  assert.equal(CRONTAB_RECONCILE_LOCK_ROOT, resolved.CUTOVER_ROOT_DIR,
    'the application and the entrypoints must anchor the crontab lock at the SAME root-owned '
    + 'namespace. They are two literals in two languages, so this is the only thing that holds them '
    + 'together — and a divergence here is the finding the relocation fixed, reintroduced.')
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    assert.equal(shellConstant(src, 'CUTOVER_ROOT_DIR', name).split('=')[1]?.replace(/["']/g, ''),
      CRONTAB_RECONCILE_LOCK_ROOT,
      `${name} must anchor at the same namespace root as the application`)
  }
  // …and the two COMPONENTS agree between the shell library and the module, resolved from the
  // shell's own assignments rather than read off the composed path.
  assert.match(CRONTAB_LOCK_LIB_SRC, new RegExp(`^CRONTAB_LOCK_DIRNAME="${CRONTAB_RECONCILE_LOCK_DIRNAME}"$`, 'm'),
    'the shell library and the application must name the same lock DIRECTORY component')
  assert.match(CRONTAB_LOCK_LIB_SRC, new RegExp(`^CRONTAB_LOCK_FILENAME="${CRONTAB_RECONCILE_LOCK_FILENAME.replace('.', '\\.')}"$`, 'm'),
    'and the same lock FILE component')
  // …and the harness's own paths are the shipped derivation, so nothing below is measuring a file
  // the application would never open.
  assert.equal(CRONTAB_LOCK_DIRNAME_EXPECTED, CRONTAB_RECONCILE_LOCK_DIRNAME,
    'the component this file composes its harness paths from must be the shipped one')

  // --- and the APPLICATION, resolved by the shipped function against the same root ---
  const savedState = process.env.STATE_DIRECTORY
  const savedOverride = process.env.OTI_CRONTAB_LOCK_PATH
  const savedRoot = process.env.OTI_CUTOVER_STATE_ROOT
  // The real root is /etc/ims-cutover-state and no test may create it, so the anchor is moved to a
  // harness directory of the SAME SHAPE — a `locks` subdirectory beneath it, which is what the
  // entrypoints' preparation makes — and the installer's composition is re-run against that same
  // anchor. What is compared is therefore two DERIVATIONS, not two strings.
  const agreementRoot = join(HARNESS, 'agreement-root')
  mkdirSync(join(agreementRoot, CRONTAB_RECONCILE_LOCK_DIRNAME), { recursive: true })
  const shellAgainstHarnessRoot = await sh(
    `set -eu\nsource '${CRONTAB_LOCK_LIB}'\n`
    + `crontab_lock_paths '${agreementRoot}' '${join(HARNESS, 'agreement-legacy')}'\n`
    + "printf '%s\\n' \"${CRONTAB_LOCK_FILE}\"")
  assert.equal(shellAgainstHarnessRoot.code, 0, shellAgainstHarnessRoot.stderr)
  const shellLock = shellAgainstHarnessRoot.stdout.trim()
  try {
    process.env.OTI_CUTOVER_STATE_ROOT = agreementRoot
    delete process.env.STATE_DIRECTORY
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'the shared derivation'), shellLock,
      'THE assertion: the two writers must resolve one FILE, not share a basename under two roots')

    // THE NAMESPACE OUTRANKS $STATE_DIRECTORY, which is the relocation itself. Before the relocation the
    // StateDirectory WAS the answer, and it is the directory the service account owns.
    process.env.STATE_DIRECTORY = resolved.DATA_DIR
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'with a StateDirectory set'), shellLock,
      'the root-owned namespace must win over $STATE_DIRECTORY, or the application is back on a '
      + 'path the service account can rename within')
    // …and over the test-only path override.
    process.env.OTI_CRONTAB_LOCK_PATH = join(HARNESS, 'somewhere-else.lock')
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'with the path override set'), shellLock,
      'the namespace must win over the override, or the two writers can be configured apart again')

    // WHERE THE PRE-RELOCATION LOCATION IS STILL THE ANSWER, AND IT IS EXACTLY ONE CASE: a host
    // where no entrypoint of this build has run, so the shared lock directory is not there. That is
    // what keeps a THIS-build application and a PREVIOUS-build entrypoint on one inode during the
    // rollout; the mirror case is prepare_legacy_crontab_lock() in the shell library.
    const untouchedRoot = join(HARNESS, 'namespace-never-created')
    process.env.OTI_CUTOVER_STATE_ROOT = untouchedRoot
    assert.equal(existsSync(join(untouchedRoot, CRONTAB_RECONCILE_LOCK_DIRNAME)), false,
      'precondition: this root must have no lock directory in it')
    const legacy = crontabReconcileLockPath()
    assert.equal(legacy.ok === true ? legacy.source : null, 'state-directory')
    assert.equal(resolvedLockPath(legacy, 'the pre-relocation fallback'),
      join(resolved.DATA_DIR, CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME),
      'and it must be the very path the pre-relocation build locked, which is what the bridge in '
      + 'scripts/lib/crontab-lock.sh reaches for')
    assert.equal(legacy.ok === true ? legacy.path : '', resolved.CRONTAB_LEGACY_LOCK_FILE,
      'resolved against the installer own composition of it, not typed here')

    // A colon-separated list (a unit with several StateDirectory= entries) takes the first.
    process.env.STATE_DIRECTORY = `${resolved.DATA_DIR}:/var/lib/something-else`
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'a colon-separated StateDirectory'),
      resolved.CRONTAB_LEGACY_LOCK_FILE)

    // A value that is not an absolute path is not systemd's, and is ignored rather than joined.
    process.env.STATE_DIRECTORY = 'onetwoinventory'
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'a relative StateDirectory'),
      join(HARNESS, 'somewhere-else.lock'))

    // AND AN UNANSWERABLE STATE AT THE SHARED LOCATION IS A REFUSAL, NOT A FALLBACK.
    // This is the defect class that recurs: an absence read as an answer. Absence there is not
    // forgeable, because only root can create or unlink inside /etc — but a SYMLINK, a FILE, or a
    // path that cannot be stat-ed at all are not absences, and collapsing them into one would put
    // this reconciliation on a file no other writer will ever open.
    const linkedRoot = join(HARNESS, 'namespace-symlinked')
    mkdirSync(linkedRoot, { recursive: true })
    symlinkSync(join(HARNESS, 'agreement-root', CRONTAB_RECONCILE_LOCK_DIRNAME),
      join(linkedRoot, CRONTAB_RECONCILE_LOCK_DIRNAME))
    process.env.OTI_CUTOVER_STATE_ROOT = linkedRoot
    const linked = crontabReconcileLockPath()
    assert.equal(linked.ok, false,
      'a SYMLINK at the lock directory must be refused rather than followed: lstat is what tells '
      + 'them apart, and `existsSync` would have said "there it is"')
    assert.match(linked.ok === false ? linked.error : '', /is not a directory \(it is a symbolic link\)/)

    const fileRoot = join(HARNESS, 'namespace-file')
    mkdirSync(fileRoot, { recursive: true })
    writeFileSync(join(fileRoot, CRONTAB_RECONCILE_LOCK_DIRNAME), '')
    process.env.OTI_CUTOVER_STATE_ROOT = fileRoot
    assert.equal(crontabReconcileLockPath().ok, false,
      'a regular FILE at the lock directory must be refused too')

    const sealedRoot = join(HARNESS, 'namespace-sealed')
    mkdirSync(sealedRoot, { recursive: true })
    chmodSync(sealedRoot, 0o000)
    process.env.OTI_CUTOVER_STATE_ROOT = sealedRoot
    const sealed = crontabReconcileLockPath()
    chmodSync(sealedRoot, 0o755)
    assert.equal(sealed.ok, false,
      'a lock directory that cannot be STAT-ED is not an absence: an unstattable path must refuse, '
      + 'because falling back on it is how a process ends up holding an exclusion nothing else '
      + 'contends for')
    assert.match(sealed.ok === false ? sealed.error : '', /could not be inspected \(EACCES\)/)

    // NOT VACUOUS: the same three shapes, with the ENOENT case beside them, do NOT refuse — so the
    // refusals above are decisions about the state and not a function that refuses everything.
    process.env.OTI_CUTOVER_STATE_ROOT = untouchedRoot
    assert.equal(crontabReconcileLockPath().ok, true,
      'a genuine ENOENT must still resolve, or the rollout fallback could never be reached')
  } finally {
    if (savedState === undefined) delete process.env.STATE_DIRECTORY
    else process.env.STATE_DIRECTORY = savedState
    process.env.OTI_CRONTAB_LOCK_PATH = savedOverride
    process.env.OTI_CUTOVER_STATE_ROOT = savedRoot
  }

  // --- AND WHERE IT IS NOT: the two placements this round and r23/r24 ruled out ---
  assert.equal(installerLock,
    join(resolved.CUTOVER_ROOT_DIR, CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME))
  assert.equal(resolved.CRONTAB_LOCK_DIR,
    join(resolved.CUTOVER_ROOT_DIR, CRONTAB_RECONCILE_LOCK_DIRNAME),
    'the root-owned lock DIRECTORY is part of the agreement too: the application joins the same '
    + 'component onto the same root, so a rename on either side splits the exclusion (r24)')
  assert.ok(!installerLock.startsWith(`${resolved.APP_DIR}/`),
    'a lock under APP_DIR cannot be opened under ProtectSystem=strict (Codex r23)')
  // AND NOT ANYWHERE UNDER THE SERVICE-OWNED STATE DIRECTORY, which is the relocation itself. Anywhere
  // beneath it — not merely directly in it — is renameable by the account that owns it.
  assert.ok(!installerLock.startsWith(`${resolved.DATA_DIR}/`),
    'the lock must not be under the systemd StateDirectory: systemd creates that directory owned by '
    + 'the service account, and `rename(2)` needs write permission on the PARENT and nothing at all '
    + 'about what it moves — so that account can put the root-owned lock directory aside and leave '
    + 'its own at the name, and the two parties then lock different inodes while both report '
    + 'exclusion')
  assert.notEqual(installerLock, join(resolved.DATA_DIR, CRONTAB_RECONCILE_LOCK_FILENAME))
  // The PRE-RELOCATION path is still composed, and it is still that one, because the bridge and the
  // installer's ownership prune both name it.
  assert.equal(resolved.CRONTAB_LEGACY_LOCK_FILE,
    join(resolved.DATA_DIR, CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME),
    'the bridge must reach the location the previous build actually locks')
})


// ---------------------------------------------------------------------------
// 9b — LOAD-BEARING: THE DIRECTORY IS SWAPPED AFTER THE SHELL HAS PREPARED, AND THE TWO PARTIES
//      STILL CANNOT BOTH ENTER
//
// THE FINDING, AS A SCENARIO. The shell prepares the lock and holds a descriptor on the inode it
// proved. The account the application runs as then renames the lock DIRECTORY aside and installs a
// replacement. `acquireCrontabFileLock` opens the current pathname for its own acquisition, finds the
// replacement, locks it, and its own `fdStillMatchesPath` PASSES — the descriptor does match the
// pathname; the pathname is the thing that changed meaning. Both parties are then inside the critical
// section, on different inodes, and the loser's schedule is discarded after being reported as saved.
//
// WHAT THE REMEDY IS, AND THEREFORE WHAT THIS TEST MUST MEASURE. It is not a check — it is WHERE THE
// LOCK LIVES. The rename needs write permission on the lock directory's PARENT and nothing at all on
// the directory being moved, so the only thing that can stop it is a parent the attempting account
// may not write. So the property under test is a PERMISSION on the parent, and the test models the
// application account's position the way section 16 already models it: with the ordinary DAC write
// check, produced here by making the namespace root unwritable to the process attempting the rename.
// On a real install that root is /etc/ims-cutover-state, root-owned 0711, and the account attempting
// the rename is ${APP_USER}; the check the kernel performs is the same one.
//
// AND THE CONTROL IS THE DEFECT ITSELF. With a parent the account CAN write — which is exactly where
// the lock used to live, inside the service's own StateDirectory — the identical scenario is run
// again and the two parties DO both enter, on two different inodes. Without that control the
// assertion above could be passing because the harness never managed to swap anything, or because
// the application party simply went last.
// ---------------------------------------------------------------------------

/**
 * One end-to-end run of the scenario, against a namespace root this test builds.
 *
 * `parentWritable` is the ONE thing that differs between the assertion and its control.
 */
async function swapAfterPreparation(parentWritable: boolean): Promise<{
  shellComposed: string
  appResolved: string
  appSource: string
  shellInode: string
  pathNamesAfterSwap: string
  swapSucceeded: boolean
  swapError: string
  shellHeldDuringApp: boolean
  appEnteredDuringShell: boolean
  appInodeDuringShell: string | null
  appErrorDuringShell: string
  appEnteredAfterShell: boolean
  appInodeAfterShell: string | null
  shellStillHeldItsOwnInode: boolean
}> {
  const root = mkdtempSync(join(HARNESS, `swap-${parentWritable ? 'writable' : 'sealed'}-`))
  const namespaceRoot = join(root, 'namespace')
  const legacy = join(root, 'legacy-state')
  mkdirSync(namespaceRoot, { recursive: true, mode: 0o755 })
  mkdirSync(legacy, { recursive: true, mode: 0o755 })
  const lockDir = join(namespaceRoot, CRONTAB_LOCK_DIRNAME_EXPECTED)
  const lockFile = join(lockDir, '.crontab-reconcile.lock')
  const ready = join(root, 'ready.fifo')
  const go = join(root, 'go.fifo')
  await sh(`mkfifo '${ready}' '${go}'`)
  // A DECOY AT THE PRE-RELOCATION LOCATION, and it is load-bearing for this test rather than scenery.
  // $STATE_DIRECTORY is set below, and it holds a perfectly usable lock file of its own — so an
  // application that preferred it, or that anchored its derivation anywhere but the namespace root,
  // would resolve a DIFFERENT pathname and then take an exclusion the shell will never contend for.
  // That is the "both sides must derive the same location" half of the finding, and without the decoy
  // this test would pass on it.
  mkdirSync(join(legacy, CRONTAB_LOCK_DIRNAME_EXPECTED), { recursive: true, mode: 0o755 })
  writeFileSync(join(legacy, CRONTAB_LOCK_DIRNAME_EXPECTED, '.crontab-reconcile.lock'), '')

  // --- THE SHELL PARTY: the shipped library, the shipped composition, the shipped preparation.
  const shell = spawn('bash', ['-c', `set -u
die() { echo "DIE: $*" >&2; exit 1; }
warn() { echo "WARN: $*" >&2; }
# THE ACCOUNT THIS HARNESS CAN ACTUALLY BECOME. prepare_crontab_lock now asks
# whether \${APP_USER} can OPEN the lock, by attempting it as that account. A harness that is
# not root cannot become another account at all, and the shipped helper reads that as "the
# question could not be asked" and REFUSES -- correctly. So the harness names ITSELF, which is
# the same escape hatch deploy.sh's as_app_user() and install.sh's run_as_user() rely on: the
# probe then answers with this account's own access(2), which is the real question.
APP_USER="$(id -un)"
CUTOVER_ROOT_DIR='${namespaceRoot}'
chown() { :; }
IMS_CRONTAB_LOCK_WAIT_SECONDS=30
source '${CRONTAB_LOCK_LIB}'
source '${CUTOVER_NAMESPACE_LIB}'
crontab_lock_paths "\${CUTOVER_ROOT_DIR}" '${legacy}'
echo "COMPOSED=\${CRONTAB_LOCK_FILE}"
prepare_crontab_lock
echo "PINNED=$(LC_ALL=C stat -L -c '%d:%i' "/proc/self/fd/\${CRONTAB_LOCK_FD}")"
body() {
  echo "HELD=$(LC_ALL=C stat -L -c '%d:%i' "/proc/self/fd/\${CRONTAB_LOCK_FD}")"
  timeout ${FIFO_CHILD_BOUND_S} sh -c "echo ready > '${ready}'" || exit 124
  timeout ${FIFO_CHILD_BOUND_S} head -n 1 '${go}' > /dev/null || exit 124
}
rc=0
with_crontab_lock body || rc=$?
echo "RC=\${rc}"
`], { stdio: ['ignore', 'pipe', 'pipe'] })
  let shellOut = ''
  let shellErr = ''
  shell.stdout.on('data', (c) => { shellOut += String(c) })
  shell.stderr.on('data', (c) => { shellErr += String(c) })
  const aside = `${lockDir}-aside`
  let shellInode = ''
  let pathNamesAfterSwap = ''
  let swapSucceeded = false
  let swap: { code: number | null; stdout: string; stderr: string } = { code: null, stdout: '', stderr: '' }
  try {
    await awaitFifo(ready, `the shell party's critical section in ${root}`)

    // The announcement arrives on the FIFO; the HELD=/PINNED= lines arrive on stdout 'data' events,
    // which can lag it under load, so wait for them rather than read once.
    const held = await waitForMatch(() => shellOut, /^HELD=(\S+)$/m, 'the shell party\'s HELD= line')
    shellInode = held[1]
    // PRECONDITION: the pin and the hold are the same inode — the preparation's proof is what the
    // acquisition is taken on. Derived from the run, never typed.
    const pinned = await waitForMatch(() => shellOut, /^PINNED=(\S+)$/m, 'the shell party\'s PINNED= line')
    assert.ok(pinned && pinned[1] === shellInode,
      `the inode held must be the inode pinned at preparation: ${shellOut}${shellErr}`)
    // PRECONDITION: the shell really is holding an flock right now, measured from outside with
    // `--timeout 0` so the answer carries no timing assumption.
    assert.equal(await lockIsFreeAt(lockFile), false,
      'the shell party must genuinely hold the lock, or there is nothing for the application to race')

    // --- THE SWAP, ATTEMPTED FROM OUTSIDE, WITH THE PARENT IN THE ONE STATE THAT DIFFERS.
    if (!parentWritable) chmodSync(namespaceRoot, 0o555)
    swap = await sh(`mv '${lockDir}' '${aside}' 2>&1 && mkdir -p '${lockDir}' && : > '${lockFile}'`)
    swapSucceeded = swap.code === 0
    pathNamesAfterSwap = (await sh(`LC_ALL=C stat -c '%d:%i' '${lockFile}'`)).stdout.trim()
  } catch (error) {
    // Nothing below has run, so nothing below will release the parked shell: do it here.
    rescueFifos([ready, go])
    shell.kill('SIGKILL')
    chmodSync(namespaceRoot, 0o755)
    throw error
  }

  // --- THE APPLICATION PARTY, in this process, through the shipped module.
  const { withCrontabReconcileLock } = await import('@/lib/crontab-reconcile-lock')
  const savedRoot = process.env.OTI_CUTOVER_STATE_ROOT
  const savedWait = process.env.OTI_CRONTAB_LOCK_WAIT_MS
  const savedState = process.env.STATE_DIRECTORY
  let appEnteredDuringShell = false
  let appInodeDuringShell: string | null = null
  let appErrorDuringShell = ''
  let shellHeldDuringApp = false
  let appEnteredAfterShell = false
  let appInodeAfterShell: string | null = null
  let appResolved = ''
  let appSource = ''
  try {
    process.env.OTI_CUTOVER_STATE_ROOT = namespaceRoot
    process.env.OTI_CRONTAB_LOCK_WAIT_MS = '300'
    // SET, NOT DELETED (see the decoy above): systemd's own answer is present and points at a usable
    // lock, so an application that resolved from it instead of from the namespace root would silently
    // take the wrong inode.
    process.env.STATE_DIRECTORY = legacy
    const { crontabReconcileLockPath } = await import('@/lib/crontab-reconcile-lock')
    const located = crontabReconcileLockPath()
    appResolved = located.ok ? located.path : `REFUSED: ${located.error}`
    appSource = located.ok ? located.source : 'refused'
    const outcome = await withCrontabReconcileLock(async (lock) => {
      appInodeDuringShell = `${fstatSync(lock.fd).dev}:${fstatSync(lock.fd).ino}`
      // MEASURED FROM INSIDE THE APPLICATION'S OWN CRITICAL SECTION: is the SHELL's lock still held
      // at this instant? If it is, the two parties are inside at the same time — which is the
      // finding, and is not the same as "the application went second".
      shellHeldDuringApp = !(await lockIsFreeAt(swapSucceeded ? join(aside, '.crontab-reconcile.lock') : lockFile))
      return 'entered'
    })
    appEnteredDuringShell = outcome.locked
    if (!outcome.locked) appErrorDuringShell = outcome.error

    // …and release the shell, then ask the SAME acquisition again. A refusal that would also have
    // happened with nothing holding anything proves nothing about exclusion.
    await releaseFifo(go)
    await awaitExit(shell, `the shell party in ${root}`)
    const after = await withCrontabReconcileLock(async (lock) => {
      appInodeAfterShell = `${fstatSync(lock.fd).dev}:${fstatSync(lock.fd).ino}`
      return 'entered'
    })
    appEnteredAfterShell = after.locked
  } finally {
    if (savedRoot === undefined) delete process.env.OTI_CUTOVER_STATE_ROOT
    else process.env.OTI_CUTOVER_STATE_ROOT = savedRoot
    if (savedWait === undefined) delete process.env.OTI_CRONTAB_LOCK_WAIT_MS
    else process.env.OTI_CRONTAB_LOCK_WAIT_MS = savedWait
    if (savedState === undefined) delete process.env.STATE_DIRECTORY
    else process.env.STATE_DIRECTORY = savedState
    if (shell.exitCode === null && shell.signalCode === null) {
      rescueFifos([ready, go])
      await releaseFifo(go).catch(() => {})
      await awaitExit(shell, `the shell party in ${root}`).catch(() => {})
    }
    chmodSync(namespaceRoot, 0o755)
  }
  return {
    shellComposed: (shellOut.match(/^COMPOSED=(\S+)$/m) ?? ['', ''])[1],
    appResolved,
    appSource,
    shellInode,
    pathNamesAfterSwap,
    swapSucceeded,
    swapError: swap.stdout + swap.stderr,
    shellHeldDuringApp,
    appEnteredDuringShell,
    appInodeDuringShell,
    appErrorDuringShell,
    appEnteredAfterShell,
    appInodeAfterShell,
    shellStillHeldItsOwnInode: shellOut.includes('RC=0'),
  }
}

/** Can an INDEPENDENT process take the lock on THIS file right now? `--timeout 0`, so no timing. */
async function lockIsFreeAt(path: string): Promise<boolean> {
  const { code } = await sh(`flock --exclusive --timeout 0 '${path}' true`)
  return code === 0
}

test('[crontab-lock-fence] the directory is SWAPPED after the shell prepared, and the two parties still cannot both enter', async () => {
  const sealed = await swapAfterPreparation(false)

  // WHAT THIS ASSERTION EXAMINED, printed so a reader can see the scenario really happened rather
  // than take the pass on trust.
  const examined = JSON.stringify(sealed, null, 1)

  // PRECONDITION 0 — THE TWO PARTIES COMPOSED THE SAME PATHNAME, each from its own side: the shell
  // by running the shipped `crontab_lock_paths`, the application by running the shipped
  // `crontabReconcileLockPath`. If they did not, nothing below is a statement about exclusion at all
  // — and because BOTH would still resolve without error, this assertion is the only thing that can
  // see it. $STATE_DIRECTORY is deliberately set to a directory holding a usable lock of its own, so
  // an application that preferred it would fail HERE rather than pass by luck.
  assert.equal(sealed.appResolved, sealed.shellComposed,
    `the two parties must derive ONE pathname, and the application must not have been drawn to the `
    + `pre-relocation location \`$STATE_DIRECTORY\` still names:\n${examined}`)
  assert.equal(sealed.appSource, 'shared',
    `and it must get there through the SHARED branch:\n${examined}`)

  // PRECONDITION 1 — the swap was really ATTEMPTED and was REFUSED by the parent's permissions.
  // That is the remedy: a parent the attempting account may not write.
  assert.equal(sealed.swapSucceeded, false,
    `the rename of the lock directory must be REFUSED when its parent is not writable by the `
    + `account attempting it — that, and not the lock file's own mode, is what closes this finding:\n${examined}`)
  assert.match(sealed.swapError, /Permission denied|Operation not permitted/,
    `and refused for that reason rather than for some other:\n${examined}`)

  // PRECONDITION 2 — the pathname therefore STILL names the inode the shell is holding. Derived from
  // the run on both sides; nothing here is typed.
  assert.equal(sealed.pathNamesAfterSwap, sealed.shellInode,
    `after the attempted swap the pathname must still name the inode the shell pinned:\n${examined}`)

  // THE ASSERTION — the application could not enter while the shell was inside.
  assert.equal(sealed.appEnteredDuringShell, false,
    `the application must NOT enter while the shell holds the lock:\n${examined}`)
  assert.match(sealed.appErrorDuringShell, /Another crontab reconciliation is still running/,
    `and it must be refused BECAUSE the lock is held, not for some other reason:\n${examined}`)
  assert.equal(sealed.appInodeDuringShell, null,
    `and it must not have got a descriptor into a critical section at all:\n${examined}`)

  // NOT VACUOUS, TWO WAYS.
  //  (a) the SAME acquisition succeeds once the shell has let go — so the refusal above is the
  //      exclusion and not a broken module;
  //  (b) and it succeeds ON THE SHELL'S OWN INODE — so the two parties were contending for one
  //      object. A pass in which the application entered on a different inode would be the defect
  //      wearing the shape of a fix.
  assert.equal(sealed.appEnteredAfterShell, true,
    `the application must reconcile normally once the shell releases:\n${examined}`)
  assert.equal(sealed.appInodeAfterShell, sealed.shellInode,
    `and on the inode the shell was holding — same inode, same lock, kernel exclusion:\n${examined}`)
})

test('[crontab-lock-fence] CONTROL: with a parent the account CAN write, that same swap splits the two parties', async () => {
  // THE FINDING, RUN. Everything is identical except that the namespace root is left writable by the
  // account attempting the rename — which is where the lock used to live: inside the service's own
  // systemd StateDirectory, which systemd creates owned by that very account.
  //
  // This is what makes the test above an assertion about the PARENT. Without it, that test would pass
  // on a harness that had failed to swap anything, on a module that refused every acquisition, and on
  // a lock file whose own mode happened to stop the replacement.
  const writable = await swapAfterPreparation(true)
  const examined = JSON.stringify(writable, null, 1)

  assert.equal(writable.appResolved, writable.shellComposed,
    `the control must differ from the assertion above in exactly ONE thing — the parent's mode — so `
    + `the two parties must still be composing one pathname here:\n${examined}`)
  assert.equal(writable.swapSucceeded, true,
    `the rename must succeed when its parent is writable — that is the finding:\n${examined}`)
  assert.notEqual(writable.pathNamesAfterSwap, writable.shellInode,
    `and the pathname must then name a DIFFERENT inode from the one the shell holds:\n${examined}`)

  // BOTH PARTIES INSIDE, ON TWO INODES, AND THE OVERLAP MEASURED RATHER THAN INFERRED.
  assert.equal(writable.appEnteredDuringShell, true,
    `with the swap done, the application enters although the shell is inside:\n${examined}`)
  assert.equal(writable.shellHeldDuringApp, true,
    `and the shell's own lock was still held at that instant — measured from inside the `
    + `application's critical section with \`flock --timeout 0\`, so this is simultaneity and not `
    + `ordering:\n${examined}`)
  assert.notEqual(writable.appInodeDuringShell, writable.shellInode,
    `on a different inode, which is why both were granted:\n${examined}`)
})


// ---------------------------------------------------------------------------
// 9c — THE ROLLOUT BRIDGE, AND THE STATES IN WHICH IT REFUSES RATHER THAN PRETENDS
//
// Moving a lock is also a way to lose one. On the first cutover of this release against an existing
// host, the process serving that host was built before the relocation and goes on resolving
// ${DATA_DIR}/locks/.crontab-reconcile.lock. An entrypoint that locked only the new location would be
// excluded from nothing during that window — the same silent loss of exclusion this whole round
// removes. prepare_legacy_crontab_lock() takes BOTH locks where that means something, and says out
// loud where it does not.
//
// THE THREE STATES, each exercised against the shipped library in a real bash:
//   (a) the old lock is there, in a directory only this run may write   -> BOTH inodes are held
//   (b) the old lock is there, in a directory ANOTHER account may write -> nothing opened, and the
//       warning names what is NOT excluded (a lock on a name inside a directory somebody else may
//       write proves nothing: the entry can be renamed between the two opens)
//   (c) the old lock is not there at all — a fresh install                -> nothing created
// ---------------------------------------------------------------------------

/** Run one crontab read-modify-write against a namespace root and a pre-relocation state directory. */
async function bridgeProbe(namespaceRoot: string, legacyStateDir: string): Promise<{
  code: number | null
  stdout: string
  stderr: string
}> {
  return sh(`set -u
die() { echo "DIE: $*" >&2; exit 1; }
warn() { echo "WARN: $*" >&2; }
# THE ACCOUNT THIS HARNESS CAN ACTUALLY BECOME. prepare_crontab_lock now asks
# whether \${APP_USER} can OPEN the lock, by attempting it as that account. A harness that is
# not root cannot become another account at all, and the shipped helper reads that as "the
# question could not be asked" and REFUSES -- correctly. So the harness names ITSELF, which is
# the same escape hatch deploy.sh's as_app_user() and install.sh's run_as_user() rely on: the
# probe then answers with this account's own access(2), which is the real question.
APP_USER="$(id -un)"
CUTOVER_ROOT_DIR='${namespaceRoot}'
chown() { :; }
IMS_CRONTAB_LOCK_WAIT_SECONDS=1
source '${CRONTAB_LOCK_LIB}'
source '${CUTOVER_NAMESPACE_LIB}'
crontab_lock_paths "\${CUTOVER_ROOT_DIR}" '${legacyStateDir}'
prepare_crontab_lock
echo "LEGACY_FD=\${CRONTAB_LEGACY_LOCK_FD:-none}"
body() {
  echo "INSIDE"
  # Which inodes does this process hold an flock on, right now? Asked from OUTSIDE the process, so
  # the answer is the kernel's and not this library's opinion of itself.
  if flock --exclusive --timeout 0 "\${CRONTAB_LOCK_FILE}" true 2>/dev/null; then
    echo 'CANONICAL_HELD=no'
  else
    echo 'CANONICAL_HELD=yes'
  fi
  if [[ -e "\${CRONTAB_LEGACY_LOCK_FILE}" ]]; then
    if flock --exclusive --timeout 0 "\${CRONTAB_LEGACY_LOCK_FILE}" true 2>/dev/null; then
      echo 'LEGACY_HELD=no'
    else
      echo 'LEGACY_HELD=yes'
    fi
  else
    echo 'LEGACY_HELD=absent'
  fi
}
rc=0
with_crontab_lock body || rc=$?
echo "RC=\${rc}"
echo "LEGACY_EXISTS_AFTER=$([[ -e "\${CRONTAB_LEGACY_LOCK_FILE}" ]] && echo yes || echo no)"
`)
}

/** A namespace root of the shipped shape, and a pre-relocation state directory beside it. */
function bridgeSandbox(name: string): { namespaceRoot: string; legacy: string; legacyLockDir: string; legacyLock: string } {
  const root = mkdtempSync(join(HARNESS, `bridge-${name}-`))
  const namespaceRoot = join(root, 'namespace')
  const legacy = join(root, 'legacy-state')
  mkdirSync(namespaceRoot, { recursive: true, mode: 0o755 })
  mkdirSync(legacy, { recursive: true, mode: 0o755 })
  const legacyLockDir = join(legacy, CRONTAB_LOCK_DIRNAME_EXPECTED)
  return { namespaceRoot, legacy, legacyLockDir, legacyLock: join(legacyLockDir, '.crontab-reconcile.lock') }
}

test('[crontab-lock-fence] where the PRE-RELOCATION lock is still there, the entrypoint holds BOTH inodes', async () => {
  const { namespaceRoot, legacy, legacyLockDir, legacyLock } = bridgeSandbox('both')
  mkdirSync(legacyLockDir, { recursive: true, mode: 0o755 })
  writeFileSync(legacyLock, '')
  // PRECONDITION: this directory IS one only this run may write — which is what makes a lock taken
  // inside it mean anything, and is the condition the shipped helper checks.
  assert.equal(statSync(legacyLockDir).mode & 0o022, 0)
  assert.equal(statSync(legacyLockDir).uid, process.getuid?.())

  const run = await bridgeProbe(namespaceRoot, legacy)
  assert.equal(run.code, 0, `${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /^INSIDE$/m, 'the body must have run')
  assert.doesNotMatch(run.stdout, /^LEGACY_FD=none$/m,
    `the pre-relocation lock must have been pinned: ${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /^CANONICAL_HELD=yes$/m,
    'the canonical lock must be held inside the critical section')
  assert.match(run.stdout, /^LEGACY_HELD=yes$/m,
    'and so must the pre-relocation one, or a predecessor build is excluded by nothing during the '
    + `rollout: ${run.stdout}${run.stderr}`)

  // AND BOTH ARE RELEASED, measured from outside after the run: a bridge that leaked either lock
  // would wedge every later cutover AND every predecessor reconciliation on the box.
  assert.equal(await lockIsFreeAt(legacyLock), true, 'the pre-relocation lock must be released')
  assert.equal(await lockIsFreeAt(join(namespaceRoot, CRONTAB_LOCK_DIRNAME_EXPECTED, '.crontab-reconcile.lock')), true,
    'and so must the canonical one')
})

test('[crontab-lock-fence] where the PRE-RELOCATION directory is one ANOTHER account may write, nothing is opened and the run says what is not excluded', async () => {
  const { namespaceRoot, legacy, legacyLockDir, legacyLock } = bridgeSandbox('unsafe')
  mkdirSync(legacyLockDir, { recursive: true, mode: 0o777 })
  writeFileSync(legacyLock, '')
  chmodSync(legacyLockDir, 0o777)
  // PRECONDITION: it really is other-writable, which is what makes a lock inside it prove nothing.
  assert.notEqual(statSync(legacyLockDir).mode & 0o022, 0)

  const run = await bridgeProbe(namespaceRoot, legacy)
  assert.equal(run.code, 0, `the run must continue — the CANONICAL exclusion is unaffected: ${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /^LEGACY_FD=none$/m,
    `no descriptor may be opened on a lock that proves nothing: ${run.stdout}`)
  assert.match(run.stdout, /^CANONICAL_HELD=yes$/m,
    'and the canonical exclusion must still be taken — this degrades the bridge, not the lock')
  assert.match(run.stdout, /^LEGACY_HELD=no$/m,
    'the pre-relocation inode must NOT be locked')
  // AND IT IS SAID OUT LOUD, naming what is not excluded rather than leaving a reader to infer it.
  assert.match(run.stderr, /is not a directory only this run may write/)
  assert.match(run.stderr, /NOTHING WAS OPENED, LOCKED OR CREATED THERE/)
  assert.match(run.stderr, /is NOT excluded by this run/)
})

test('[crontab-lock-fence] where there is no PRE-RELOCATION lock, nothing is created at that location', async () => {
  const { namespaceRoot, legacy, legacyLockDir, legacyLock } = bridgeSandbox('fresh')
  assert.equal(existsSync(legacyLockDir), false, 'precondition: a fresh host has no old lock directory')

  const run = await bridgeProbe(namespaceRoot, legacy)
  assert.equal(run.code, 0, `${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /^LEGACY_FD=none$/m, 'no bridge is attempted')
  assert.match(run.stdout, /^CANONICAL_HELD=yes$/m, 'and the canonical exclusion is taken as usual')
  assert.match(run.stdout, /^LEGACY_EXISTS_AFTER=no$/m,
    'NOTHING may be created at the pre-relocation location on a fresh host: putting a root-owned '
    + 'directory back inside the state directory for no reader would also make "the old lock exists" '
    + 'stop meaning "a predecessor may still be using it"')
  assert.equal(existsSync(legacyLockDir), false)
  assert.equal(existsSync(legacyLock), false)
  // …and it is silent about it, because there is nothing an operator has to do.
  assert.doesNotMatch(run.stderr, /NOT excluded/)
})

/**
 * Prepare both locks, then hold ONE of them from a separate process and run a read-modify-write.
 * Reports which path with_crontab_lock says the conflict was about, and which one is really held.
 */
async function conflictProbe(namespaceRoot: string, legacyStateDir: string, hold: 'legacy' | 'canonical'): Promise<{
  code: number | null
  stdout: string
  stderr: string
}> {
  return sh(`set -u
die() { echo "DIE: $*" >&2; exit 1; }
warn() { :; }
APP_USER="$(id -un)"
CUTOVER_ROOT_DIR='${namespaceRoot}'
chown() { :; }
IMS_CRONTAB_LOCK_WAIT_SECONDS=1
source '${CRONTAB_LOCK_LIB}'
source '${CUTOVER_NAMESPACE_LIB}'
crontab_lock_paths "\${CUTOVER_ROOT_DIR}" '${legacyStateDir}'
prepare_crontab_lock
held="\${CRONTAB_${hold === 'legacy' ? 'LEGACY_' : ''}LOCK_FILE}"
flock --exclusive "\${held}" sleep 5 &
holder=$!
sleep 0.5
body() { echo "BODY-RAN"; }
rc=0
with_crontab_lock body || rc=$?
kill "\${holder}" 2>/dev/null || true
echo "RC=\${rc}"
echo "CONFLICT_RC=\${CRONTAB_LOCK_CONFLICT}"
echo "REPORTED=\${CRONTAB_LOCK_CONFLICT_FILE:-\${CRONTAB_LOCK_FILE}}"
echo "HELD=\${held}"
echo "LEGACY=\${CRONTAB_LEGACY_LOCK_FILE}"
echo "CANONICAL=\${CRONTAB_LOCK_FILE}"
`)
}

function kv(out: string, key: string): string {
  const m = new RegExp(`^${key}=(.*)$`, 'm').exec(out)
  return m ? m[1] : ''
}

test('[crontab-lock-fence] a conflict on the PRE-RELOCATION lock is reported against that path, not the canonical one', async () => {
  const { namespaceRoot, legacy, legacyLockDir, legacyLock } = bridgeSandbox('conflict-legacy')
  mkdirSync(legacyLockDir, { recursive: true, mode: 0o755 })
  writeFileSync(legacyLock, '')
  const run = await conflictProbe(namespaceRoot, legacy, 'legacy')
  assert.equal(kv(run.stdout, 'RC'), kv(run.stdout, 'CONFLICT_RC'), `${run.stdout}${run.stderr}`)
  assert.doesNotMatch(run.stdout, /BODY-RAN/, 'the body must not run without the lock')
  assert.equal(kv(run.stdout, 'REPORTED'), kv(run.stdout, 'LEGACY'))
  assert.equal(kv(run.stdout, 'REPORTED'), kv(run.stdout, 'HELD'))
  assert.notEqual(kv(run.stdout, 'REPORTED'), kv(run.stdout, 'CANONICAL'))
})

test('[crontab-lock-fence] a conflict on the CANONICAL lock is reported against the canonical path, with or without a bridge', async () => {
  const withBridge = bridgeSandbox('conflict-canonical-bridge')
  mkdirSync(withBridge.legacyLockDir, { recursive: true, mode: 0o755 })
  writeFileSync(withBridge.legacyLock, '')
  const a = await conflictProbe(withBridge.namespaceRoot, withBridge.legacy, 'canonical')
  assert.equal(kv(a.stdout, 'RC'), kv(a.stdout, 'CONFLICT_RC'), `${a.stdout}${a.stderr}`)
  assert.equal(kv(a.stdout, 'REPORTED'), kv(a.stdout, 'CANONICAL'))
  assert.equal(kv(a.stdout, 'REPORTED'), kv(a.stdout, 'HELD'))

  const noBridge = bridgeSandbox('conflict-canonical-fresh')
  const b = await conflictProbe(noBridge.namespaceRoot, noBridge.legacy, 'canonical')
  assert.equal(kv(b.stdout, 'RC'), kv(b.stdout, 'CONFLICT_RC'), `${b.stdout}${b.stderr}`)
  assert.equal(kv(b.stdout, 'REPORTED'), kv(b.stdout, 'CANONICAL'))
})

test('[crontab-lock-fence] no caller message names the canonical lock for a conflict without going through the conflict path', () => {
  for (const f of ['scripts/install.sh', 'scripts/deploy.sh', 'scripts/update.sh']) {
    const src = readFileSync(join(process.cwd(), f), 'utf8')
    for (const line of src.split('\n')) {
      if (/CRONTAB_LOCK_CONFLICT\b/.test(line) && /printf '[^']*%s/.test(line)) {
        assert.match(line, /CRONTAB_LOCK_CONFLICT_FILE/, `${f}: ${line.slice(0, 120)}`)
      }
    }
  }
})

// ---------------------------------------------------------------------------
// 9d — AN UNREADABLE, UNSTATTABLE OR UNEXPECTED STATE REFUSES, ON BOTH SIDES
//
// The defect class this branch is about is an absence read as an answer. Section 9 covers the
// application's four; these are the shell's.
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] the preparation REFUSES a namespace root, a lock directory or a descriptor it cannot establish', async () => {
  // (1) A NAMESPACE ROOT THAT IS OTHER-WRITABLE. ensure_cutover_root_dir() reads the mode back off the
  // descriptor it stepped into and refuses — which is the whole of the protection, because a parent
  // another account may write hands every name inside it back to that account.
  const wide = mkdtempSync(join(HARNESS, 'refuse-wide-'))
  const wideRoot = join(wide, 'namespace')
  mkdirSync(wideRoot, { mode: 0o777 })
  chmodSync(wideRoot, 0o777)
  const wideRun = await bridgeProbe(wideRoot, join(wide, 'legacy'))
  // NOTE the shape of this one: ensure_cutover_root_dir() CHMODS the root to 0711 first, so a
  // directory this run owns is repaired rather than refused. What must not happen is that a root
  // this run could NOT narrow is accepted, and that is (2).
  assert.equal(wideRun.code, 0,
    `a root this run owns is narrowed to 0711 and accepted: ${wideRun.stdout}${wideRun.stderr}`)
  assert.equal(statSync(wideRoot).mode & 0o022, 0,
    'and it really was narrowed — the acceptance is not a pass over an other-writable directory')

  // (2) A NAMESPACE ROOT THAT IS A SYMLINK. Refused before and after the `mkdir -p`, because
  // `mkdir -p` succeeds SILENTLY inside a link's target.
  const linked = mkdtempSync(join(HARNESS, 'refuse-link-'))
  mkdirSync(join(linked, 'elsewhere'))
  symlinkSync(join(linked, 'elsewhere'), join(linked, 'namespace'))
  const linkedRun = await bridgeProbe(join(linked, 'namespace'), join(linked, 'legacy'))
  assert.equal(linkedRun.code, 1, `a symlinked namespace root must be refused: ${linkedRun.stdout}`)
  assert.match(linkedRun.stderr, /could not be established as a directory owned by this run/)
  assert.equal(readdirSync(join(linked, 'elsewhere')).length, 0,
    'and nothing may be created inside the directory the link points at')

  // (3) A LOCK DIRECTORY THAT IS NOT TRAVERSABLE BY OTHER ACCOUNTS. It satisfies every other rule —
  // 0700 is not group- or other-writable — and leaves the APPLICATION unable to open the lock, so
  // the exclusion would have one party. Refused rather than shipped.
  const narrow = mkdtempSync(join(HARNESS, 'refuse-narrow-'))
  const narrowRoot = join(narrow, 'namespace')
  mkdirSync(join(narrowRoot, CRONTAB_LOCK_DIRNAME_EXPECTED), { recursive: true, mode: 0o700 })
  chmodSync(join(narrowRoot, CRONTAB_LOCK_DIRNAME_EXPECTED), 0o700)
  const narrowRun = await bridgeProbe(narrowRoot, join(narrow, 'legacy'))
  assert.equal(narrowRun.code, 1, `a lock directory at 0700 must be refused: ${narrowRun.stdout}`)
  assert.match(narrowRun.stderr, /not traversable by other accounts/)
  assert.match(narrowRun.stderr, /cannot join this exclusion/)
  // NOT VACUOUS: the SAME directory at 0755 is accepted, so this is a decision about the mode.
  chmodSync(join(narrowRoot, CRONTAB_LOCK_DIRNAME_EXPECTED), 0o755)
  const widened = await bridgeProbe(narrowRoot, join(narrow, 'legacy'))
  assert.equal(widened.code, 0, `${widened.stdout}${widened.stderr}`)

  // (4) A LOCK DIRECTORY THAT IS OTHER-WRITABLE. The service account could replace the lock inside
  // it, which is the r24 finding with the parent moved. Refused, not chmod-ed away.
  const wideLock = mkdtempSync(join(HARNESS, 'refuse-widelock-'))
  const wideLockRoot = join(wideLock, 'namespace')
  mkdirSync(join(wideLockRoot, CRONTAB_LOCK_DIRNAME_EXPECTED), { recursive: true, mode: 0o777 })
  chmodSync(join(wideLockRoot, CRONTAB_LOCK_DIRNAME_EXPECTED), 0o777)
  const wideLockRun = await bridgeProbe(wideLockRoot, join(wideLock, 'legacy'))
  assert.equal(wideLockRun.code, 1, `an other-writable lock directory must be refused: ${wideLockRun.stdout}`)
  assert.match(wideLockRun.stderr, /group- or other-writable/)

  // (5) AN ACQUISITION WITH NO PREPARATION AT ALL. The descriptor is the only evidence a preparation
  // happened, and `with_crontab_lock` refuses without one rather than opening the name itself —
  // which is what it used to do, twice, on every acquisition.
  const unprepared = await sh(`set -u
die() { echo "DIE: $*" >&2; exit 1; }
warn() { echo "WARN: $*" >&2; }
# THE ACCOUNT THIS HARNESS CAN ACTUALLY BECOME. prepare_crontab_lock now asks
# whether \${APP_USER} can OPEN the lock, by attempting it as that account. A harness that is
# not root cannot become another account at all, and the shipped helper reads that as "the
# question could not be asked" and REFUSES -- correctly. So the harness names ITSELF, which is
# the same escape hatch deploy.sh's as_app_user() and install.sh's run_as_user() rely on: the
# probe then answers with this account's own access(2), which is the real question.
APP_USER="$(id -un)"
source '${CRONTAB_LOCK_LIB}'
source '${CUTOVER_NAMESPACE_LIB}'
crontab_lock_paths '${join(HARNESS, 'cutover-state')}' '${LEGACY_STATE_DIR}'
body() { echo INSIDE; }
with_crontab_lock body`)
  assert.equal(unprepared.code, 1, `${unprepared.stdout}${unprepared.stderr}`)
  assert.doesNotMatch(unprepared.stdout, /INSIDE/,
    'and the body must not run: a crontab write without the exclusion IS the defect')
  assert.match(unprepared.stderr, /before prepare_crontab_lock pinned the crontab reconciliation lock/)

  // (6) AND A PATHNAME THAT NO LONGER NAMES THE PINNED INODE. Only root can cause this at the
  // canonical location, and this run stops rather than going on holding a lock the application will
  // never contend for — which is the objection the shell-only pin earned the first time.
  const diverged = mkdtempSync(join(HARNESS, 'refuse-diverged-'))
  const divergedRoot = join(diverged, 'namespace')
  mkdirSync(divergedRoot, { mode: 0o755 })
  const divergedRun = await sh(`set -u
die() { echo "DIE: $*" >&2; exit 1; }
warn() { echo "WARN: $*" >&2; }
# THE ACCOUNT THIS HARNESS CAN ACTUALLY BECOME. prepare_crontab_lock now asks
# whether \${APP_USER} can OPEN the lock, by attempting it as that account. A harness that is
# not root cannot become another account at all, and the shipped helper reads that as "the
# question could not be asked" and REFUSES -- correctly. So the harness names ITSELF, which is
# the same escape hatch deploy.sh's as_app_user() and install.sh's run_as_user() rely on: the
# probe then answers with this account's own access(2), which is the real question.
APP_USER="$(id -un)"
CUTOVER_ROOT_DIR='${divergedRoot}'
chown() { :; }
IMS_CRONTAB_LOCK_WAIT_SECONDS=1
source '${CRONTAB_LOCK_LIB}'
source '${CUTOVER_NAMESPACE_LIB}'
crontab_lock_paths "\${CUTOVER_ROOT_DIR}" '${join(diverged, 'legacy')}'
prepare_crontab_lock
echo "PINNED=$(LC_ALL=C stat -L -c '%d:%i' "/proc/self/fd/\${CRONTAB_LOCK_FD}")"
# THE DIVERGENCE, made after the preparation: the entry at the name becomes a different inode while
# this shell goes on holding the one it proved. On a real install only root can do this.
mv "\${CRONTAB_LOCK_FILE}" "\${CRONTAB_LOCK_FILE}.aside"
: > "\${CRONTAB_LOCK_FILE}"
echo "NAMES=$(LC_ALL=C stat -c '%d:%i' "\${CRONTAB_LOCK_FILE}")"
body() { echo INSIDE; }
with_crontab_lock body`)
  assert.equal(divergedRun.code, 1, `a diverged pathname must end the run: ${divergedRun.stdout}${divergedRun.stderr}`)
  // PRECONDITIONS, DERIVED FROM THE RUN: a preparation happened, and the name really does resolve to
  // a different inode afterwards. Without both, the refusal could be about anything.
  const pinnedInode = divergedRun.stdout.match(/^PINNED=(\S+)$/m)
  const namedInode = divergedRun.stdout.match(/^NAMES=(\S+)$/m)
  assert.ok(pinnedInode && namedInode, divergedRun.stdout)
  assert.notEqual(pinnedInode![1], namedInode![1],
    `the divergence must really have happened: ${divergedRun.stdout}`)
  assert.doesNotMatch(divergedRun.stdout, /INSIDE/, 'and the body must not have run')
  assert.match(divergedRun.stderr, /no longer names the inode this run pinned/)
})


// ---------------------------------------------------------------------------
// 9e — LOAD-BEARING: THE LOCK THE SECOND PARTY CANNOT OPEN
//
// THE FINDING, AND IT IS THE INVERSE OF 9b's. r1 made the two parties name one inode; it said
// nothing about whether the second can OPEN it. A canonical lock file that already exists as
// root-owned 0600 — what any privileged run under a 077 umask leaves — satisfied every
// post-condition the preparation made, because they ask about TYPE, OWNER and IDENTITY. The root
// entrypoint then rewrote the crontab under an exclusion it really held while the application could
// not open the file at all, so EVERY reconciliation it attempted was refused and every schedule
// change already committed to the database was silently never applied. Measured in a real bash with
// both parties: preparation accepted a 0600 lock, root's rewrite landed, both application
// reconciliations were refused with EACCES, and neither of their schedule lines reached the crontab.
//
// WHY THE ASSERTION IS NOT A MODE COMPARISON, and this is the part that has to be checked rather
// than trusted: `mode & 0044` does not bound what a POSIX ACL grants or withholds. A 0644 file
// carrying `user:<app>:---` is UNREADABLE by that account and a bits rule accepts it. So the shipped
// check asks `access(2)` AS THE ACCOUNT, and the rule below is that no arithmetic on the lock FILE's
// mode decides it.
//
// WHAT THIS SUITE CAN AND CANNOT REACH, said plainly rather than skipped over. An unprivileged
// single-uid runner has one identity, so it cannot build "root owns the file at 0600 and a DIFFERENT
// account is shut out", and it cannot build a named-user ACL entry for another account. What it CAN
// do is exercise the same helper through its self branch, where the answer really is this account's
// own `access(2)`: a file this account cannot read (mode 0000 — `access(2)` applies the owner class,
// which has nothing), the repair, a repair that could not work, and a question that could not be
// asked at all. The two-identity cases are measured by a root rig and reported on the issue; the
// source rule below is what stops a regression to bits in between.
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] preparation REFUSES, or repairs, a lock the application account cannot open', async () => {
  // (1) THE ORDINARY CASE. A lock this account can read is accepted, and NOTHING is widened — a
  // repair that fired on every install would make the warning meaningless.
  const fine = join(HARNESS, 'openable-lock')
  await sh(`rm -rf '${fine}' && mkdir -p '${preparerLockDir(fine)}' && chmod 0755 '${fine}/state' '${preparerLockDir(fine)}'`
    + ` && : > '${join(preparerLockDir(fine), '.crontab-reconcile.lock')}'`
    + ` && chmod 0644 '${join(preparerLockDir(fine), '.crontab-reconcile.lock')}'`)
  const ok = await runInstallerPreparer(fine)
  assert.equal(ok.code, 0, `${ok.stdout}${ok.stderr}`)
  assert.doesNotMatch(ok.stderr, /has been widened/,
    `a lock the account can already open must not be touched:\n${ok.stderr}`)
  assert.equal(statSync(join(preparerLockDir(fine), '.crontab-reconcile.lock')).mode & 0o777, 0o644)

  // (2) AND (3) ARE ASKED OF ensure_app_user_can_open_lock DIRECTLY, and the reason is a real
  // constraint rather than convenience. Production's shape is "a descriptor on a file the OTHER party
  // cannot open": root opens a 0600 lock perfectly well and the service account cannot. A harness
  // with ONE identity cannot build that through prepare_crontab_lock, because its own pinning `exec`
  // is the thing that would fail — measured: `exec {FD}<file` on a 0000 file this account owns is
  // EACCES, so the preparation refuses before the probe is reached, which is the right refusal for
  // the wrong reason. The equivalent state IS reachable one level down: take the descriptor while the
  // file is still readable, then narrow it. Permission is checked at `open(2)` and never again, so
  // the fd survives and the helper meets exactly what it meets in production.
  assert.notEqual(process.getuid?.(), 0,
    'this test models the second party with the ordinary DAC read check, which does not apply to '
    + 'root — run the unit tests as an unprivileged user')

  const helperProbe = async (stubChmod: boolean) => {
    const dir = mkdtempSync(join(HARNESS, `openability-${stubChmod ? 'stuck' : 'repair'}-`))
    const lock = join(dir, '.crontab-reconcile.lock')
    writeFileSync(lock, '')
    chmodSync(lock, 0o644)
    return {
      lock,
      inode: statSync(lock).ino,
      run: await sh(`set -u
die() { echo "DIE: $*" >&2; exit 1; }
warn() { echo "WARN: $*" >&2; }
APP_USER="$(id -un)"
source '${CRONTAB_LOCK_LIB}'
source '${CUTOVER_NAMESPACE_LIB}'
# The descriptor is taken while the file is still openable, then the file is narrowed — which is the
# state a root-side preparation is in when the OTHER account cannot open the lock.
exec {fd}<'${lock}'
/bin/chmod 0000 '${lock}'
echo "BEFORE=$(if [ -r '${lock}' ]; then echo readable; else echo unreadable; fi)"
${stubChmod ? 'chmod() { :; }' : ''}
rc=0
ensure_app_user_can_open_lock "\${fd}" '${lock}' 'the crontab reconciliation lock' || rc=$?
echo "RC=\${rc}"
echo "AFTER=$(if [ -r '${lock}' ]; then echo readable; else echo unreadable; fi)"`),
    }
  }

  // (2) A LOCK THE OTHER PARTY CANNOT OPEN IS REPAIRED, AND THE REPAIR IS PROVED BY ASKING AGAIN.
  const repair = await helperProbe(false)
  assert.match(repair.run.stdout, /^BEFORE=unreadable$/m,
    `precondition: the account must genuinely be unable to read it first:\n${repair.run.stdout}${repair.run.stderr}`)
  assert.match(repair.run.stdout, /^RC=0$/m,
    `the helper must repair this, not refuse it:\n${repair.run.stdout}${repair.run.stderr}`)
  assert.match(repair.run.stdout, /^AFTER=readable$/m,
    'the PROPERTY, not the call: the account must actually be able to read it afterwards')
  assert.match(repair.run.stderr, /has been widened to 0644 by this run/,
    `and it must SAY it widened the file — a silent repair is how a guard stops meaning anything:\n${repair.run.stderr}`)
  assert.match(repair.run.stderr, /being openable by that account is what makes the application a party to this exclusion/, 'and say why it is repairing it')
  assert.equal(statSync(repair.lock).ino, repair.inode,
    'and it is the SAME inode — the repair is an fchmod of the descriptor, not a replacement, so the '
    + 'lock the application will open is the one this run pinned')
  assert.equal(statSync(repair.lock).mode & 0o777, 0o644)

  // (3) A REPAIR THAT COULD NOT WORK IS A REFUSAL. `chmod` stubbed to a no-op that reports success is
  // exactly the state narrow_held_lock()'s prose worries about — a read-only mount, an immutable
  // attribute, or an ACL the mode cannot reach all look like this from here.
  const stuck = await helperProbe(true)
  assert.match(stuck.run.stdout, /^BEFORE=unreadable$/m, stuck.run.stdout)
  assert.match(stuck.run.stdout, /^RC=1$/m,
    `a permission this run could not repair must be a refusal:\n${stuck.run.stdout}${stuck.run.stderr}`)
  assert.match(stuck.run.stdout, /^AFTER=unreadable$/m,
    'and the file is still unreadable — the refusal is not a report of a repair that happened')
  assert.doesNotMatch(stuck.run.stderr, /has been widened/,
    'and it must NOT claim to have widened anything')

  // …and the refusal the CALLER builds on it ends the run and says what the consequence would be.
  // Reached end to end by making the probe itself answer NO, which is the one lever a single-uid
  // harness has over the account's access without touching the pinning open.
  const unopenable = join(HARNESS, 'unopenable-lock')
  await sh(`rm -rf '${unopenable}' && mkdir -p '${preparerLockDir(unopenable)}'`
    + ` && chmod 0755 '${unopenable}/state' '${preparerLockDir(unopenable)}'`
    + ` && : > '${join(preparerLockDir(unopenable), '.crontab-reconcile.lock')}'`
    + ` && chmod 0644 '${join(preparerLockDir(unopenable), '.crontab-reconcile.lock')}'`)
  const refused = await runInstallerPreparer(unopenable, { stubs: ['app_user_can_open() { return 1; }'] })
  assert.equal(refused.code, 1, `the preparation must END the run:\n${refused.stdout}${refused.stderr}`)
  assert.match(refused.stderr, /cannot open/)
  assert.ok(refused.stderr.includes(join(preparerLockDir(unopenable), '.crontab-reconcile.lock')),
    'and name the file')
  assert.match(refused.stderr, /every reconciliation the running service attempts is REFUSED/,
    'and say what the consequence would have been, which is the whole reason this is not a warning')

  // (4) A QUESTION THAT COULD NOT BE ASKED IS A REFUSAL TOO, which is the other half of failing
  // closed: `runuser` exits non-zero both when the file is unreadable and when it cannot assume the
  // account, and reading the second as "unreadable" would send this run into a pointless repair
  // while reading it as "fine" would ship the defect.
  const unasked = join(HARNESS, 'unaskable-lock')
  await sh(`rm -rf '${unasked}' && mkdir -p '${preparerLockDir(unasked)}' && chmod 0755 '${unasked}/state' '${preparerLockDir(unasked)}'`
    + ` && : > '${join(preparerLockDir(unasked), '.crontab-reconcile.lock')}'`
    + ` && chmod 0644 '${join(preparerLockDir(unasked), '.crontab-reconcile.lock')}'`)
  const noAccount = await runInstallerPreparer(unasked, { appUser: "'no-such-account-cutover'" })
  assert.equal(noAccount.code, 1,
    `a permission question this run could not ask must END the run, even though the FILE is 0644 and `
    + `every bits rule would have accepted it:\n${noAccount.stdout}${noAccount.stderr}`)
  assert.match(noAccount.stderr, /could not run a command as that account at all/)
  assert.match(noAccount.stderr, /An unanswerable permission question is not permission/)
})

test('[crontab-lock-fence] the openability decision is not made from mode BITS, on either lock', () => {
  // THE RULE THIS SUITE CAN HOLD THAT ITS ONE IDENTITY CANNOT DEMONSTRATE. `mode & 0044` accepts a
  // 0644 file whose ACL withholds read from the service account, and refuses a 0640 file whose ACL
  // grants it — an earlier round established that a mode does not bound an ACL, and this question is the
  // direction where the mask theorem gives nothing. So the decision must be an ATTEMPTED ACCESS, and
  // this is an ABSENCE check, which is universal: no arithmetic on the lock file's mode anywhere in
  // the two preparation bodies or in the helper they call.
  const body = withoutCommentsOrMessages([
    installerPreparer(),
    installerPreparer('prepare_legacy_crontab_lock'),
    installerPreparer('app_user_can_open'),
    installerPreparer('ensure_app_user_can_open_lock'),
  ].join('\n'))

  // It must ASK, as the account, and it must read the answer as a TOKEN rather than as a status.
  assert.match(body, /self="\$\(id -un\)" \|\| return 2/,
    'the probe must TAKE the status of `id -un`: its own caller invokes it with `|| rc=$?`, which '
    + 'suspends errexit, so an `id` that could not run would otherwise yield the empty string and '
    + 'fall through to a branch trying to become an account nothing had named (the r30/r31 rule)')
  assert.match(body, /if \[\[ "\$\{self\}" == "\$\{APP_USER\}" \]\]; then/,
    'and it must compare the running account against ${APP_USER} — that is the branch that makes '
    + 'the mechanism exercisable by a harness with one identity')
  assert.match(body, /runuser -u "\$\{APP_USER\}" -- sh -c 'if \[ -r "\$1" \]; then echo YES; else echo NO; fi'/,
    'and it must BECOME that account and ask access(2) there')
  assert.match(body, /YES\) return 0 ;;/)
  assert.match(body, /NO\) {2}return 1 ;;/)
  assert.match(body, /\*\) {3}return 2 ;;/,
    'and anything that is neither answer must be status 2 — the question could not be asked')

  // AND THE REPAIR IS AIMED AT THE DESCRIPTOR, never at the pathname.
  assert.match(body, /chmod 0644 "\/proc\/self\/fd\/\$\{fd\}"/,
    'the widening must be an fchmod through the magic link, as narrow_held_lock() does it')
  const chmods = body.split('\n').map((l) => l.trim()).filter((l) => /(^|[^_\w])chmod\b/.test(l))
  assert.deepEqual(chmods, ['chmod 0644 "/proc/self/fd/${fd}" 2>/dev/null || true'],
    `exactly one chmod in these four bodies, and it names no pathname: ${chmods.join(' / ')}`)
  // ITS STATUS IS DELIBERATELY DISCARDED, and that is only safe because the PROPERTY is asked again
  // afterwards. A `chmod` whose result is assumed is the mistake this whole file is about; what makes
  // `|| true` correct here is the probe on the next line, so the two are asserted together.
  const afterChmod = body.split('\n').map((l) => l.trim())
  const chmodAt = afterChmod.findIndex((l) => l.startsWith('chmod 0644 "/proc/self/fd/'))
  assert.notEqual(chmodAt, -1)
  assert.ok(afterChmod.slice(chmodAt + 1, chmodAt + 4).some((l) => l.startsWith('app_user_can_open ')),
    'the repair must be followed by the SAME question being asked again, within three statements — '
    + `otherwise the discarded status is the only evidence it worked: ${afterChmod.slice(chmodAt + 1, chmodAt + 4).join(' / ')}`)

  // THE ABSENCE RULE, AND IT IS THE ONLY THING IN THIS SUITE THAT CAN SEE A REGRESSION TO BITS.
  // A harness with one identity cannot tell an attempted access from a mode comparison
  // BEHAVIOURALLY — both answer "no" for a file it cannot read and "yes" after the repair — so the
  // distinction has to be held at the source. It is stated as an ABSENCE, which is universal:
  // NOTHING a `stat` returns may decide this question, anywhere in the probe.
  const probe = withoutCommentsOrMessages(installerPreparer('app_user_can_open'))
  assert.doesNotMatch(probe, /\bstat\b/,
    'the openability decision must not be computed from anything `stat` returns — a mode cannot '
    + 'answer it, and every bits-based form of this '
    + `check needs a stat:\n${probe}`)
  assert.doesNotMatch(probe, /8#/, 'and no octal arithmetic decides it either')
  // AND THE TWO STATEMENTS THAT DO DECIDE IT ARE AN EXACT ROSTER, so a third route cannot be added
  // beside them.
  const decisions = probe.split('\n').map((l) => l.trim())
    .filter((l) => /return 0|return 1|return 2/.test(l))
  assert.deepEqual(decisions, [
    '[[ -n "${APP_USER:-}" ]] || return 2',
    'self="$(id -un)" || return 2',
    '[[ -r "${path}" ]] || return 1',
    'return 0',
    'return 2',
    'YES) return 0 ;;',
    'NO)  return 1 ;;',
    '*)   return 2 ;;',
  ], `the probe's decisions must be exactly these: ${decisions.join(' / ')}`)
  // THE DECISION HAS TWO HALVES: app_user_can_open ASKS; ensure_app_user_can_open_lock
  // INTERPRETS, repairs and re-asks. The same absence rules are applied to the second half, because
  // a bits shortcut inserted there reintroduces the round-2 HIGH past the probe's rules. A third
  // function added to the decision must be added to DECISION_FUNCTIONS, and the roster below pins it.
  const DECISION_FUNCTIONS = ['app_user_can_open', 'ensure_app_user_can_open_lock']
  const definedHere = CRONTAB_LOCK_LIB_SRC.split('\n').map((l) => l.trim())
    .filter((l) => /^\w*can_open\w*\(\) \{$/.test(l))
    .map((l) => l.replace('() {', '')).sort()
  assert.deepEqual(definedHere, [...DECISION_FUNCTIONS].sort(),
    'every *can_open* function in the library is part of the openability decision and must be covered')
  const interpreter = withoutCommentsOrMessages(installerPreparer('ensure_app_user_can_open_lock'))
  assert.doesNotMatch(interpreter, /\bstat\b/,
    'the interpreting half must not decide openability from a mode either')
  assert.doesNotMatch(interpreter, /8#/, 'nor from octal arithmetic')
  const interpDecisions = interpreter.split('\n').map((l) => l.trim())
    .filter((l) => /return 0|return 1/.test(l))
  assert.deepEqual(interpDecisions, ['return 0', 'return 1', 'return 1', 'return 0', 'return 1'],
    `the interpreting half's decisions must be exactly these: ${interpDecisions.join(' / ')}`)
  assert.match(`${interpreter}\nbits="$(stat -c '%a' "${'${path}'}")"`, /\bstat\b/,
    'the stat rule must still catch the mutant the reviewer reintroduced')
  // NOT VACUOUS, both ways: the stat rule fires on the bits form appended to the same body, and the
  // roster fires on a route added beside the two that are allowed.
  assert.match(`${probe}\nfile_mode="$(LC_ALL=C stat -c '%a' "${'${path}'}")"`, /\bstat\b/,
    'the stat rule must still catch a bits-based decision')
  assert.notDeepEqual(
    `${probe}\n[[ "${'${path}'}" == /etc/* ]] && return 0`.split('\n').map((l) => l.trim())
      .filter((l) => /return 0|return 1|return 2/.test(l)),
    decisions, 'and the roster must still catch a third route')

  // AND BOTH LOCKS GO THROUGH THE ONE HELPER, so the rule is not fixed in one place and left wrong
  // in the other. Asked of the two preparation bodies, as an exact roster.
  const calls = withoutCommentsOrMessages(
    `${installerPreparer()}\n${installerPreparer('prepare_legacy_crontab_lock')}`)
    .split('\n').map((l) => l.trim()).filter((l) => l.includes('ensure_app_user_can_open_lock'))
  assert.deepEqual(calls, [
    'ensure_app_user_can_open_lock "${CRONTAB_LOCK_FD}" "${CRONTAB_LOCK_FILE}" "the crontab reconciliation lock" || die \\',
    'if ! ensure_app_user_can_open_lock "${CRONTAB_LEGACY_LOCK_FD}" "${CRONTAB_LEGACY_LOCK_FILE}" "the pre-relocation crontab lock"; then',
  ], `the canonical lock DIES and the pre-relocation one DECLINES, and both ask: ${calls.join(' / ')}`)
})

test('[crontab-lock-fence] a pinning `exec` that FAILED is refused by this library, not by the caller\'s errexit', async () => {
  // A ROUND-1 CLAIM THAT WAS FALSE, AND THE TEST THAT WOULD HAVE CAUGHT IT. r1 wrote: "A FAILED
  // `exec` REDIRECTION ENDS A NON-INTERACTIVE SHELL, so there is no state in which this function
  // returns with ${CRONTAB_LOCK_FD} empty and the caller believing a lock was prepared." MEASURED
  // here: that is true only under `errexit`, which all three entrypoints happen to set — so it was a
  // property of the CALLER, not of this library, and the library shipped a guarantee it did not make.
  //
  // The failure direction was safe by luck: an unset fd makes `/proc/self/fd/` a DIRECTORY, which
  // verify_held_lock() refuses. A guarantee that rests on which of two wrong things happens first is
  // not a guarantee, so the open's success is now asked.
  const root = join(HARNESS, 'unopenable-pin')
  const lock = join(preparerLockDir(root), '.crontab-reconcile.lock')
  await sh(`rm -rf '${root}' && mkdir -p '${preparerLockDir(root)}' && chmod 0755 '${root}/state' '${preparerLockDir(root)}'`
    + ` && : > '${lock}' && chmod 0000 '${lock}'`)
  assert.notEqual(process.getuid?.(), 0,
    'root bypasses the DAC read check, so this test needs an unprivileged runner')
  assert.equal((await sh(`test -r '${lock}'`)).code === 0, false,
    'precondition: the open this test needs to fail must genuinely be impossible for this account')

  // WITHOUT errexit — which is what this library alone guarantees. The `exec` fails, the shell
  // CONTINUES, and the refusal must come from the check this round added.
  const lax = await runInstallerPreparer(root, { errexit: false })
  assert.equal(lax.code, 1,
    `a pinning open that failed must END the run even with errexit off:\n${lax.stdout}${lax.stderr}`)
  assert.match(lax.stderr, /could not be opened read-only by this run, so there is no descriptor to take the crontab exclusion on/,
    `and the refusal must be THIS library's, naming the file — not bash's redirection error followed `
    + `by whatever happens next:\n${lax.stderr}`)
  assert.ok(lax.stderr.includes(lock), 'and it must name the path')
  assert.doesNotMatch(lax.stdout, /^PREPARED=/m,
    'and the preparation must not report having prepared anything')

  // PRECONDITION FOR THE CLAIM ABOVE, measured rather than asserted from the manual: the bare
  // redirection really does leave the variable unset and really does continue.
  const bareBehaviour = await sh(`set -uo pipefail\nFD=""\nexec {FD}<'${lock}' || true\n`
    + `echo "CONTINUED=yes FD=[\${FD}]"\nexit 0`)
  assert.match(bareBehaviour.stdout, /^CONTINUED=yes FD=\[\]$/m,
    `the whole reason this check exists: without errexit a failed \`exec {VAR}<\` leaves the variable `
    + `unset and carries on:\n${bareBehaviour.stdout}${bareBehaviour.stderr}`)

  // AND WITH errexit — the entrypoints' own setting — the run also stops, so the check has not made
  // anything worse for them. It is the SAME sandbox, so this is one thing differing.
  const strict = await runInstallerPreparer(root)
  assert.equal(strict.code, 1, `${strict.stdout}${strict.stderr}`)

  // NOT VACUOUS: the same sandbox with a lock this account CAN open prepares normally, under both
  // settings. So the refusals above are about the failed open and not about the harness.
  await sh(`chmod 0644 '${lock}'`)
  for (const errexit of [true, false]) {
    const fine = await runInstallerPreparer(root, { errexit })
    assert.equal(fine.code, 0,
      `a lock this account can open must prepare (errexit=${errexit}):\n${fine.stdout}${fine.stderr}`)
    assert.match(fine.stdout, new RegExp(`^PREPARED=${lock}$`, 'm'))
  }
})

test('[crontab-lock-fence] a PRE-RELOCATION lock the application cannot open DECLINES the bridge rather than ending the run', async () => {
  // The one thing that differs between the two call sites, and it is deliberate: the canonical
  // exclusion is unaffected, so refusing the whole cutover over a lock belonging to a build being
  // retired would trade a working exclusion for none.
  const { namespaceRoot, legacy, legacyLockDir, legacyLock } = bridgeSandbox('unopenable')
  mkdirSync(legacyLockDir, { recursive: true, mode: 0o755 })
  writeFileSync(legacyLock, '')
  chmodSync(legacyLock, 0o644)

  // THE PROBE IS MADE TO ANSWER "NO" FOR THE PRE-RELOCATION LOCK ONLY, which is the one lever a
  // single-uid harness has: it cannot own a file its own account may not open AND have the privileged
  // side open it, and narrowing the file would make the pinning `exec` fail first (see section 9e's
  // note on that). The helper under test is the shipped one and so is everything it calls; what is
  // substituted is the ANSWER a second identity would have given.
  const run = await sh(`set -u
die() { echo "DIE: $*" >&2; exit 1; }
warn() { echo "WARN: $*" >&2; }
APP_USER="$(id -un)"
CUTOVER_ROOT_DIR='${namespaceRoot}'
chown() { :; }
IMS_CRONTAB_LOCK_WAIT_SECONDS=1
source '${CRONTAB_LOCK_LIB}'
source '${CUTOVER_NAMESPACE_LIB}'
app_user_can_open() { case "$1" in *'${CRONTAB_LOCK_DIRNAME_EXPECTED}'/*) [[ "$1" == '${legacyLock}' ]] && return 1 ;; esac; return 0; }
crontab_lock_paths "\${CUTOVER_ROOT_DIR}" '${legacy}'
prepare_crontab_lock
echo "LEGACY_FD=\${CRONTAB_LEGACY_LOCK_FD:-none}"
body() { echo INSIDE; }
rc=0
with_crontab_lock body || rc=$?
echo "RC=\${rc}"`)

  assert.equal(run.code, 0,
    `the run must CONTINUE — the canonical exclusion is unaffected:\n${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /^INSIDE$/m, 'and the crontab read-modify-write must still happen')
  assert.match(run.stdout, /^LEGACY_FD=none$/m,
    `no descriptor may be left open on a lock that excludes nothing:\n${run.stdout}`)
  assert.match(run.stderr, /cannot open .*\.crontab-reconcile\.lock/)
  assert.match(run.stderr, /NOTHING IS LOCKED THERE/)
  assert.match(run.stderr, /is NOT excluded by this run/,
    'and it must say what is not excluded rather than leaving a reader to infer it')
  assert.match(run.stderr, /already refusing every reconciliation for the same reason/,
    'and say that the predecessor is in the same state, which is why there is nothing to bridge to')

  // NOT VACUOUS: the same sandbox, with the probe answering YES for that path, takes the bridge. So
  // the decline above is a decision about openability and not a bridge that never works.
  const bridged = await bridgeProbe(namespaceRoot, legacy)
  assert.equal(bridged.code, 0, `${bridged.stdout}${bridged.stderr}`)
  assert.doesNotMatch(bridged.stdout, /^LEGACY_FD=none$/m,
    `a readable pre-relocation lock must still be pinned:\n${bridged.stdout}`)
  assert.match(bridged.stdout, /^LEGACY_HELD=yes$/m)
})

// ---------------------------------------------------------------------------
// 10 — the chosen path survives the SHIPPED hardened unit's sandboxing
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] the lock path is reachable under every sandboxing directive in the shipped hardened unit', async () => {
  const {
    CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME, CRONTAB_RECONCILE_LOCK_ROOT,
    crontabReconcileLockPath,
  } = await import('@/lib/crontab-reconcile-lock')

  // The unit that the previous round was NOT checked against. Read it, do not describe it.
  const UNIT = readFileSync(join(REPO_ROOT, 'deploy/systemd/ims-stage.service'), 'utf8')
  const directive = (name: string) =>
    UNIT.split('\n').filter((l) => l.startsWith(`${name}=`)).map((l) => l.slice(name.length + 1).trim())

  // The constraint that broke the old path: everything is read-only except what is named.
  assert.deepEqual(directive('ProtectSystem'), ['strict'],
    'if this unit stops being strict the reasoning below changes — re-derive it, do not relax it')
  const readWrite = directive('ReadWritePaths')
  assert.ok(readWrite.length > 0)

  const workingDirectory = directive('WorkingDirectory')[0]
  assert.ok(workingDirectory, 'the unit must set WorkingDirectory')
  assert.ok(!readWrite.includes(workingDirectory),
    'the app directory itself is NOT read-write here — which is exactly why cwd was the wrong home '
    + `for the lock (ReadWritePaths: ${readWrite.join(', ')})`)

  // The StateDirectory is still read out of the unit, because two things below still rest on it: the
  // listener proof in scripts/install.sh section 12b compares a live process's own
  // $STATE_DIRECTORY against it, and it is where the PRE-RELOCATION lock a predecessor build takes
  // lives. It is NO LONGER where the crontab lock is.
  const stateNames = directive('StateDirectory')
  assert.deepEqual(stateNames.length, 1, 'exactly one StateDirectory, or $STATE_DIRECTORY is ambiguous')
  const stateDirectory = `/var/lib/${stateNames[0]}`

  // WHY READ-ONLY IS ENOUGH, AND WHY THE RELOCATION DID NOT UNDO r23. r23 moved the lock
  // to the StateDirectory because `ProtectSystem=strict` makes the app tree read-only and a lock
  // there could not be CREATED. The lock now lives under /etc, which strict also makes read-only —
  // and that is sufficient, because nothing the service does to this file needs write access:
  // `flock(2)` locks the open file DESCRIPTION whatever its access mode, `openLockFile`'s read-only
  // fallback is the normal path on an installed host anyway (the file is root-owned 0644), and the
  // privileged party is what CREATES it. `ProtectSystem=strict` remounts /usr, /boot and /efi
  // read-only and makes /etc read-only; it does not make /etc invisible, and no directive in this
  // unit hides it. The census below is what holds that claim: a directive that could is unclassified
  // and fails.
  assert.ok(!readWrite.some((entry) => entry === '/etc' || entry.startsWith('/etc/')),
    'the unit must NOT open /etc up for writing: the crontab lock beneath it is root-owned on '
    + 'purpose, and a service that could write there could replace it')
  assert.ok(CRONTAB_RECONCILE_LOCK_ROOT.startsWith('/etc/'),
    'the reasoning above is about /etc specifically, so the root must be under it')

  const savedState = process.env.STATE_DIRECTORY
  const savedRoot = process.env.OTI_CUTOVER_STATE_ROOT
  try {
    // Under this unit the lock resolves beneath the ROOT-OWNED namespace and NOT inside the
    // StateDirectory, whatever systemd exports — which is the relocation, asserted rather than
    // described. The real root cannot be created by a test, so the branch is taken with an anchor of
    // the same shape and the STATE_DIRECTORY the unit would produce set alongside it: the assertion
    // is that the StateDirectory is ignored.
    const unitRoot = join(HARNESS, 'unit-namespace')
    mkdirSync(join(unitRoot, CRONTAB_RECONCILE_LOCK_DIRNAME), { recursive: true })
    process.env.OTI_CUTOVER_STATE_ROOT = unitRoot
    process.env.STATE_DIRECTORY = stateDirectory
    const located = crontabReconcileLockPath()
    assert.equal(located.ok, true)
    assert.equal(located.ok === true ? located.path : null,
      join(unitRoot, CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME),
      'under this unit the lock must resolve beneath the root-owned namespace, not inside the '
      + 'StateDirectory the service account owns')
    assert.ok(!(located.ok === true ? located.path : '').startsWith(`${stateDirectory}/`),
      'and it must not be under the StateDirectory at all')
  } finally {
    if (savedState === undefined) delete process.env.STATE_DIRECTORY
    else process.env.STATE_DIRECTORY = savedState
    process.env.OTI_CUTOVER_STATE_ROOT = savedRoot
  }

  // ------------------------------------------------------------------------
  // THE CENSUS. Every ACTIVE directive in the unit's [Service] section must be classified, by name,
  // as either reasoned-about-against-the-lock-path or explicitly neutral (Codex r24 MEDIUM).
  //
  // The previous version of this check filtered the unit's directives through a hand-picked prefix
  // regex (/^(Protect|Restrict|Private|Lock|…)/) and then asserted that what came through was
  // accounted for. That is a denylist wearing a census's clothes: `BindReadOnlyPaths=`,
  // `TemporaryFileSystem=`, `RootDirectory=`, `DynamicUser=` and `UMask=` all match none of those
  // prefixes, and every one of them can make the state directory unreachable, read-only, or resolve
  // somewhere else — the exact silent regression this test claims to prevent.
  //
  // So the direction is inverted: the unit is PARSED, and a directive nobody has classified fails,
  // whatever it is called.
  //
  // WHAT THIS CENSUS DOES NOT CATCH, said plainly: it is over directive NAMES. A directive that is
  // already classified but whose VALUE changes is caught only where a test reads that value — which
  // the four that decide the lock path do, above: ProtectSystem=, ReadWritePaths=, StateDirectory=
  // and WorkingDirectory= are each read out of the unit and asserted, not merely counted here.
  // ------------------------------------------------------------------------

  /**
   * Every directive NAME active in the [Service] section, in order, duplicates included.
   *
   * CONTINUATION, AS SYSTEMD ACTUALLY DOES IT (Codex r25 MEDIUM). The previous version cleared
   * `continuing` on any physical line that did not end in a backslash — including a COMMENT line —
   * which is not what systemd does, and made the census skippable: `ExecStart=… \`, a comment, then
   * a line that merely LOOKS like `[Unit]` left this parser believing the section had changed, so
   * every directive after it went uncounted while systemd was still reading them as [Service].
   *
   * The recommendation was to ignore blank AND comment lines while continuing. Half of that is
   * wrong, and systemd is the authority, so it was measured rather than taken — `systemd-analyze
   * verify` on scratch units under systemd 257 (it loads a unit in a test manager and reports
   * `Unknown key 'X' in section [Service]`, which is exactly "did the section switch happen"):
   *
   *   ExecStart=… \ / '# c' / '[Unit]' / Documentation=  -> Unknown key in [Service]   CONTINUED
   *   ExecStart=… \ / '# c' / ';  c' / '[Unit]' / Doc…   -> Unknown key in [Service]   CONTINUED
   *   ExecStart=… \ / '# c' / Documentation=             -> no diagnostic              SWALLOWED
   *   ExecStart=… \ / '# c' / '--flag \' / '# c' / Doc…  -> no diagnostic              SWALLOWED
   *   ExecStart=… \ / ''    / '[Unit]' / Documentation=  -> no diagnostic              ENDED
   *   ExecStart=… \ / ''    / Documentation=             -> Unknown key in [Service]   ENDED
   *   ExecStart=… \ / '# c' / ''  / '[Unit]' / Doc…      -> no diagnostic              ENDED
   *   ExecStart=… \ / ''    / '# c' / '[Unit]' / Doc…    -> no diagnostic              ENDED
   *   (control) ExecStart=… / '[Unit]' / Documentation=   -> no diagnostic              no continuation
   *
   * So: a COMMENT line inside a continuation is skipped and does NOT end it — man systemd.syntax,
   * "When a comment line or lines follow a line ending with a backslash, the comment block is
   * ignored, so the continued line is concatenated with whatever follows the comment block". A
   * BLANK line is NOT a comment for this purpose: it is consumed as the continuation's next
   * physical line and, ending in no backslash, ends it — the man page never claims otherwise, and
   * the last four rows above are the measurement. This parser follows systemd, not the
   * recommendation.
   */
  const serviceDirectiveNames = (unitText: string): string[] => {
    const names: string[] = []
    let inService = false
    let continuing = false
    for (const raw of unitText.split('\n')) {
      const line = raw.trim()
      if (continuing) {
        // Comments inside a continuation are invisible to systemd and do not end it. A blank line
        // is not a comment here: it falls through and ends the continuation, as measured above.
        if (line.startsWith('#') || line.startsWith(';')) continue
        // A continued VALUE is not a directive, however much it looks like one — and that includes
        // a line shaped like a [Section] header, which systemd consumes as part of the value.
        continuing = line.endsWith('\\')
        continue
      }
      if (/^\[.+\]$/.test(line)) { inService = line === '[Service]'; continue }
      if (!line || line.startsWith('#') || line.startsWith(';')) continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      if (inService) names.push(line.slice(0, eq).trim())
      continuing = line.endsWith('\\')
    }
    return names
  }

  // Directives that bear on WHERE the service may write, or on what the lock path resolves to.
  // Each carries the reason /var/lib/<state>/locks survives it.
  const REASONED = new Map<string, string>([
    ['ProtectSystem', 'strict — StateDirectory= is implicitly read-write, unlike WorkingDirectory'],
    ['ProtectHome', 'true — makes /home,/root,/run/user inaccessible; /var/lib is none of those'],
    ['PrivateTmp', 'true — private /tmp,/var/tmp only; /var/lib is untouched'],
    ['ProtectKernelTunables', 'true — /proc/sys and /sys only'],
    ['ProtectKernelModules', 'true — module (un)loading only'],
    ['ProtectKernelLogs', 'true — kmsg/dmesg only'],
    ['ProtectControlGroups', 'true — /sys/fs/cgroup only'],
    ['ProtectClock', 'true — system clock only'],
    ['ProtectHostname', 'true — hostname only'],
    ['NoNewPrivileges', 'true — no privilege gain; nothing here needs setuid, and the lock file is opened read-only'],
    ['RestrictSUIDSGID', 'true — forbids CREATING suid/sgid files; the lock file is 0644'],
    ['RestrictRealtime', 'true — scheduling only'],
    ['RestrictNamespaces', 'true — namespace creation only'],
    ['RestrictAddressFamilies', 'AF_INET AF_INET6 AF_UNIX — sockets only; flock(1) opens no socket'],
    ['LockPersonality', 'true — personality(2) only'],
    ['StateDirectory', 'onetwoinventory — NOT where the crontab lock is any more; it is what the installer\'s listener proof compares a live process\'s own $STATE_DIRECTORY against, where the application\'s backups live, and where a PREDECESSOR build still takes the pre-relocation lock'],
    ['StateDirectoryMode', '0750 — owned by User=; it is the reason the lock could NOT stay here, because that account can rename a root-owned subdirectory aside within a directory it owns'],
    ['ReadWritePaths', 'the app-tree exceptions to ProtectSystem=strict; the state directory needs no entry because systemd adds it implicitly'],
    ['User', 'ims — the identity systemd gives the StateDirectory to, and the identity that opens the root-owned lock file read-only'],
    ['Group', 'ims — likewise; the lock file is world-readable, so group membership is not load-bearing'],
    ['SupplementaryGroups', 'crontab — grants the group /usr/bin/crontab is setgid to, which '
      + 'NoNewPrivileges would otherwise suppress on exec. It adds a group, never a path: the lock lives '
      + 'under the StateDirectory, which is reached as User= and needs no group at all'],
    ['WorkingDirectory', 'the app tree — the cwd fallback in crontabReconcileLockPath(), which both the root-owned namespace and $STATE_DIRECTORY outrank under this unit'],
    ['Environment', 'NODE_ENV=production is what makes OTI_CRONTAB_LOCK_PATH and OTI_CUTOVER_STATE_ROOT refuse to split the exclusion; no lock variable is set here'],
    ['EnvironmentFile', 'the .env may set OTI_CRONTAB_LOCK_WAIT_MS (bounded, validated); a lock PATH or namespace ROOT set there is refused in production'],
  ])
  // Directives that place no constraint on filesystem access at all. Listed, not matched by shape.
  const NEUTRAL = new Map<string, string>([
    ['Type', 'simple — start-up notification only'],
    ['ExecStart', 'the command; it does not constrain what that command may open'],
    ['ExecStartPre', 'a `test -d` on the build output; same'],
    ['Restart', 'restart policy — the lock is released by the kernel on exit either way'],
    ['RestartSec', 'restart delay'],
  ])

  const classified = (name: string) => REASONED.has(name) || NEUTRAL.has(name)
  assert.deepEqual([...REASONED.keys()].filter((n) => NEUTRAL.has(n)), [],
    'a directive cannot be both reasoned-about and neutral')

  const present = serviceDirectiveNames(UNIT)
  assert.ok(present.length > 20, `the [Service] section must have been parsed (found ${present.length})`)
  assert.ok(present.includes('ProtectSystem') && present.includes('StateDirectory'),
    'the parse must reach the sandboxing block, or every assertion below is vacuous')
  assert.deepEqual([...new Set(present)].filter((name) => !classified(name)), [],
    'a directive in the shipped unit\'s [Service] section has not been classified. Work out what it '
    + 'does to the lock path and add it to REASONED, or state why it is irrelevant and add it to '
    + 'NEUTRAL — do not widen a pattern to make it disappear')

  // The classification is about THIS unit: a name reasoned about but no longer set is a stale claim.
  for (const name of REASONED.keys()) {
    assert.ok(directive(name).length > 0, `the unit no longer sets ${name} — re-check the reasoning`)
  }

  // --- the census PROVEN, by mutation, against the directives the prefix regex could not see ---
  const withServiceDirective = (line: string) => UNIT.replace('[Service]\n', `[Service]\n${line}\n`)
  const UNSEEN_BEFORE = [
    'BindReadOnlyPaths=/var/lib/onetwoinventory',
    'TemporaryFileSystem=/var/lib',
    'RootDirectory=/srv/empty',
    'DynamicUser=true',
    'UMask=0077',
    'BindPaths=/tmp/elsewhere:/var/lib/onetwoinventory',
    'PrivateUsers=true',
    'ProcSubset=pid',
    'RootImage=/srv/image.raw',
    'ExtensionDirectories=/srv/ext',
    'MountAPIVFS=false',
    'Vorpal=blade',
  ]
  for (const added of UNSEEN_BEFORE) {
    const name = added.slice(0, added.indexOf('='))
    const mutated = serviceDirectiveNames(withServiceDirective(added))
    assert.ok(mutated.includes(name), `the parse must see ${name}`)
    assert.deepEqual(mutated.filter((n) => !classified(n)), [name],
      `${name} must FAIL this census: it changes what /var/lib/<state>/locks is, or whether it `
      + 'exists at all, and nothing here has reasoned about it')
  }

  // --- the CONTINUATION BYPASS, closed (Codex r25 MEDIUM) ---
  //
  // Systemd is still inside [Service] at the final directive of every fixture below: the comment
  // block does not end ExecStart's continuation, and the line that LOOKS like `[Unit]` is consumed
  // as part of ExecStart's value rather than switching section. Each shape was measured with
  // `systemd-analyze verify` on systemd 257 (it reports `Unknown key 'Documentation' in section
  // [Service]` exactly when the switch did NOT happen); see serviceDirectiveNames above.
  //
  // The parser that cleared `continuing` on the comment believed the section HAD switched, so it
  // reported a clean census over a region it had silently skipped — a green build guard with
  // `TemporaryFileSystem=/var/lib` sitting unexamined on top of the state directory the lock lives
  // in. Restore that behaviour and every assertion in this loop fails.
  const CONTINUATION_BYPASS = [
    // one comment line
    'ExecStart=/bin/true \\\n# not a directive\n[Unit]\nTemporaryFileSystem=/var/lib',
    // a comment BLOCK, using both of systemd's comment characters
    'ExecStart=/bin/true \\\n# one\n; two\n[Unit]\nTemporaryFileSystem=/var/lib',
    // a comment that itself ends in a backslash — still only a comment, and still skipped
    'ExecStart=/bin/true \\\n# trailing backslash \\\n[Unit]\nTemporaryFileSystem=/var/lib',
    // the value resumed after the comment and continued again, with a second comment inside
    'ExecStart=/bin/true \\\n# one\n--flag \\\n# two\n[Unit]\nTemporaryFileSystem=/var/lib',
  ]
  for (const attempt of CONTINUATION_BYPASS) {
    const censused = serviceDirectiveNames(withServiceDirective(attempt))
    assert.ok(censused.includes('TemporaryFileSystem'),
      'a directive systemd reads as [Service] must be censused: the comment did not end the '
      + `continuation and the [Unit] line is part of ExecStart's value.\n${attempt}`)
    assert.ok(!censused.includes('Unit') && !censused.includes('[Unit]'),
      'the swallowed section header is a VALUE, not a directive, and must not be counted as one')
    assert.deepEqual(censused.filter((name) => !classified(name)), ['TemporaryFileSystem'],
      'and it must FAIL the census — this is the exact directive that can put a tmpfs over '
      + `/var/lib and make the lock path a different, empty inode.\n${attempt}`)
  }

  // The other half of the rule, and it goes the OTHER way. A BLANK line is not a comment here:
  // systemd consumes it as the continuation's next physical line and, since it ends in no
  // backslash, the continuation ENDS. So the `[Unit]` after it is a real section switch, and
  // treating blank lines like comments — which is what the review recommended — would make this
  // census claim jurisdiction over directives that are genuinely outside [Service].
  const afterBlankThenHeader = serviceDirectiveNames(withServiceDirective(
    'ExecStart=/bin/true \\\n\n[Unit]\nVorpal=blade'))
  assert.ok(!afterBlankThenHeader.includes('Vorpal'),
    'the blank line ended the continuation, so [Unit] really switched section')
  assert.ok(!afterBlankThenHeader.includes('ProtectSystem'),
    'proof that the switch was real and not merely that Vorpal was skipped: everything after it, '
    + 'including the sandboxing block, is now outside [Service] for this mutated unit')

  // …and with no section header in the way, the directive after the blank line is an ordinary
  // [Service] directive, so it IS censused. (Measured: systemd reports it as an unknown [Service]
  // key, i.e. it parsed it as a directive rather than swallowing it into ExecStart.)
  const afterBlankThenDirective = serviceDirectiveNames(withServiceDirective(
    'ExecStart=/bin/true \\\n\nVorpal=blade'))
  assert.deepEqual(afterBlankThenDirective.filter((name) => !classified(name)), ['Vorpal'],
    'a blank line ends the continuation, so what follows is a directive and must be censused')

  // …and the scope is the [Service] section only: a directive added to [Unit] or [Install] is not
  // a sandboxing claim and must not be dragged in.
  for (const outside of ['[Unit]\nDocumentation=man:systemd.exec(5)', '[Install]\nAlso=other.service']) {
    const [section, line] = outside.split('\n')
    const mutated = serviceDirectiveNames(UNIT.replace(`${section}\n`, `${section}\n${line}\n`))
    assert.deepEqual(mutated.filter((n) => !classified(n)), [],
      `${line} is outside [Service] and must not be censused`)
  }

  // Exercised, not only read: a lock file inside a directory this process CANNOT WRITE — which is
  // what the installer's root-owned locks/ is to the service user — is still lockable, because the
  // descriptor is opened read-only and flock(2) ignores the access mode. That property is the whole
  // reason the lock file can be root-owned.
  const stateLike = join(HARNESS, 'state-like')
  await sh(`rm -rf '${stateLike}' && mkdir -p '${stateLike}/${CRONTAB_RECONCILE_LOCK_DIRNAME}' && chmod 0750 '${stateLike}'`)
  const { code, stderr } = await sh(
    `set -eu\nLOCKDIR='${stateLike}/${CRONTAB_RECONCILE_LOCK_DIRNAME}'\n`
    + `( umask 022; set -C; : > "$LOCKDIR/${CRONTAB_RECONCILE_LOCK_FILENAME}" )\n`
    + 'chmod 0444 "$LOCKDIR"/* && chmod 0555 "$LOCKDIR"\n'
    + `exec 9<'${stateLike}/${CRONTAB_RECONCILE_LOCK_DIRNAME}/${CRONTAB_RECONCILE_LOCK_FILENAME}'\n`
    + 'flock --exclusive --timeout 0 9\nexec 9>&-',
  )
  assert.equal(code, 0,
    'a read-only descriptor on a read-only file in an unwritable directory must still take the '
    + `exclusive lock — if it cannot, the lock cannot be root-owned: ${stderr}`)
})

// ---------------------------------------------------------------------------
// 11 — an UNWRITABLE lock path refuses; it never reconciles unserialised
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] a lock path the service cannot open REFUSES the reconciliation and leaves the crontab alone', async () => {
  // The failure mode this would actually ship: a root-owned lock DIRECTORY that is there — so this
  // IS the shared branch — with no lock file inside it, which is what an installed host looks like
  // if the privileged preparation never ran, or if it ran against a different namespace root. The
  // only two possible behaviours are "reconcile without the lock" — the defect — and "refuse".
  const unopenableRoot = join(HARNESS, 'unopenable-namespace')
  const unopenableLocks = join(unopenableRoot, CRONTAB_LOCK_DIRNAME_EXPECTED)
  await sh(`mkdir -p '${unopenableLocks}' && chmod 0555 '${unopenableLocks}'`)

  const before = crontabText()
  writeFileSync(JOURNAL, '')

  const savedRoot = process.env.OTI_CUTOVER_STATE_ROOT
  try {
    process.env.OTI_CUTOVER_STATE_ROOT = unopenableRoot
    const result = await saveBackup(true)

    // The crontab was NOT touched: the shim journals a line the moment it is invoked at all.
    assert.deepEqual(journal(), [],
      'the crontab must not be read or written when the reconciliation could not be serialized')
    assert.equal(crontabText(), before, 'and the crontab file itself is byte-for-byte unchanged')

    // And the refusal SAYS WHY, naming the path it tried and which of the four sources produced it.
    const reported = JSON.stringify(result)
    assert.match(reported, /Could not open the crontab reconciliation lock file/)
    assert.ok(reported.includes(unopenableLocks), `the refusal must name the path it tried: ${reported}`)
    assert.match(reported, /derived from the shared source/,
      'and must name the source it derived, so an operator knows which directory to look at rather '
      + 'than being pointed at a unit directive that no longer decides this')
  } finally {
    if (savedRoot === undefined) delete process.env.OTI_CUTOVER_STATE_ROOT
    else process.env.OTI_CUTOVER_STATE_ROOT = savedRoot
    await sh(`chmod 0755 '${unopenableLocks}'`)
  }
})

test('[crontab-lock-fence] a lock file that exists but cannot be opened for writing still serializes', async () => {
  // NOT a degraded case — this is the INSTALLED shape (r24). The installer creates the lock file
  // root-owned inside a root-owned directory precisely so that no root-side operation of its own
  // can be aimed by the service user, which means the service user's write open always fails and
  // the READ-ONLY fallback always carries the lock. flock(2) does not care about the access mode.
  // A read-only mount (EROFS under ProtectSystem=strict) reaches the same fallback.
  const dir = join(HARNESS, 'readonly-lockfile')
  const lockDir = join(dir, CRONTAB_LOCK_DIRNAME_EXPECTED)
  const lock = join(lockDir, '.crontab-reconcile.lock')
  await sh(`rm -rf '${dir}' && mkdir -p '${lockDir}' && : > '${lock}'`
    + ` && chmod 0444 '${lock}' && chmod 0555 '${lockDir}' && chmod 0555 '${dir}'`)

  const { withCrontabReconcileLock } = await import('@/lib/crontab-reconcile-lock')
  const savedRoot = process.env.OTI_CUTOVER_STATE_ROOT
  try {
    // Driven through the SHARED branch, which is the installed shape: the lock directory and the
    // lock file are both there and both unwritable by this account, exactly as the root-side
    // preparation leaves them.
    process.env.OTI_CUTOVER_STATE_ROOT = dir
    let heldDuringRun: boolean | null = null
    const outcome = await withCrontabReconcileLock(async () => {
      const { code } = await sh(`flock --exclusive --timeout 0 '${lock}' true`)
      heldDuringRun = code !== 0
      return 'ran'
    })
    assert.equal(outcome.locked, true, 'an unwritable-but-present lock file must still lock')
    assert.equal(heldDuringRun, true,
      'and the exclusion must be real: an independent taker is refused while the section runs')
  } finally {
    if (savedRoot === undefined) delete process.env.OTI_CUTOVER_STATE_ROOT
    else process.env.OTI_CUTOVER_STATE_ROOT = savedRoot
    await sh(`chmod 0755 '${dir}' '${lockDir}' && chmod 0644 '${lock}'`)
  }
})

// ---------------------------------------------------------------------------
// 12 — the override cannot split the exclusion on a production install
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] both test-only overrides are refused in production, so neither can diverge from the installer', async () => {
  const {
    CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME, CRONTAB_RECONCILE_LOCK_ROOT,
    crontabReconcileLockPath,
  } = await import('@/lib/crontab-reconcile-lock')

  const env = process.env as Record<string, string | undefined>
  const savedNodeEnv = env.NODE_ENV
  const savedState = env.STATE_DIRECTORY
  const savedOverride = env.OTI_CRONTAB_LOCK_PATH
  const savedRoot = env.OTI_CUTOVER_STATE_ROOT
  const warnings: string[] = []
  const realWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }

  // PRECONDITION for every assertion below about the PATH override: the SHARED branch must not be
  // taken, because it outranks the override — so the anchor is pointed at a root with no lock
  // directory in it. That fact is asserted rather than assumed, since a stray directory there would
  // make the rest of this test pass for the wrong reason.
  const noNamespace = join(HARNESS, 'override-no-namespace')
  mkdirSync(noNamespace, { recursive: true })
  assert.equal(existsSync(join(noNamespace, CRONTAB_RECONCILE_LOCK_DIRNAME)), false)

  try {
    delete env.STATE_DIRECTORY
    env.OTI_CUTOVER_STATE_ROOT = noNamespace

    // Outside production it is honoured — this whole test file depends on that.
    env.NODE_ENV = 'test'
    env.OTI_CRONTAB_LOCK_PATH = '  /var/lib/oti/crontab.lock  '
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'the path override outside production'),
      '/var/lib/oti/crontab.lock')
    // `assert.deepEqual(warnings, [])` would narrow `warnings` to `never[]` for the rest of the
    // function, which is why this asks for the LENGTH.
    assert.equal(warnings.length, 0, 'and it warns about nothing when it is being used as intended')

    // In production it is IGNORED, and said so out loud. Silently honouring it is what gave the
    // installer and the app two different locks; silently dropping it would be no better.
    env.NODE_ENV = 'production'
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'the path override in production'),
      join(process.cwd(), CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME),
      'production must fall through to the working directory, never to the operator override')
    assert.equal(warnings.length, 2,
      'BOTH ignored overrides must be reported, not dropped in silence: the namespace root is read '
      + 'first, so its refusal comes first')
    const reported = warnings.join('\n')
    assert.match(reported, /OTI_CUTOVER_STATE_ROOT/)
    assert.match(reported, /OTI_CRONTAB_LOCK_PATH/)
    for (const warning of warnings) {
      assert.match(warning, /IGNORED/)
      assert.match(warning, /two different crontab locks/,
        'and each must say WHY it was ignored — that honouring it splits the exclusion')
    }

    // AND THE NAMESPACE ROOT OVERRIDE IS NOT MERELY WARNED ABOUT, IT IS NOT USED. In production the
    // derivation goes back to the shipped literal, so a host where the real namespace exists takes
    // it and a host where it does not falls through — either way, never to the override.
    warnings.length = 0
    env.OTI_CUTOVER_STATE_ROOT = join(HARNESS, 'agreement-root')
    assert.equal(existsSync(join(env.OTI_CUTOVER_STATE_ROOT, CRONTAB_RECONCILE_LOCK_DIRNAME)), true,
      'precondition: this override DOES have a lock directory, so honouring it would be visible')
    const inProduction = crontabReconcileLockPath()
    assert.equal(inProduction.ok === true ? inProduction.path.startsWith(`${env.OTI_CUTOVER_STATE_ROOT}/`) : null,
      false,
      'production must not derive the lock from the namespace-root override even when that root '
      + 'looks perfectly usable — that is exactly how one side gets moved and the other does not')
    assert.ok(warnings.some((w) => w.includes('OTI_CUTOVER_STATE_ROOT')),
      'and it must say so rather than silently ignoring it')

    // …and outside production that same root IS honoured, so the refusal above is a decision about
    // NODE_ENV and not a function that ignores the variable entirely.
    env.NODE_ENV = 'test'
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'the namespace override outside production'),
      join(env.OTI_CUTOVER_STATE_ROOT, CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME))

    // And with systemd present, production resolves to the state directory regardless — which is
    // the ROLLOUT fallback and is reached only because the real namespace root does not exist on
    // this box. That precondition is asserted, not assumed.
    env.NODE_ENV = 'production'
    env.OTI_CUTOVER_STATE_ROOT = noNamespace
    env.STATE_DIRECTORY = '/var/lib/one-two-inventory'
    const expected = existsSync(join(CRONTAB_RECONCILE_LOCK_ROOT, CRONTAB_RECONCILE_LOCK_DIRNAME))
      ? join(CRONTAB_RECONCILE_LOCK_ROOT, CRONTAB_RECONCILE_LOCK_DIRNAME, CRONTAB_RECONCILE_LOCK_FILENAME)
      : `/var/lib/one-two-inventory/${CRONTAB_RECONCILE_LOCK_DIRNAME}/${CRONTAB_RECONCILE_LOCK_FILENAME}`
    assert.equal(resolvedLockPath(crontabReconcileLockPath(), 'production with a StateDirectory'), expected,
      'production ignores the overrides and answers from the real namespace root if it is there, or '
      + 'from $STATE_DIRECTORY if it is not')
  } finally {
    console.warn = realWarn
    if (savedNodeEnv === undefined) delete env.NODE_ENV
    else env.NODE_ENV = savedNodeEnv
    if (savedState === undefined) delete env.STATE_DIRECTORY
    else env.STATE_DIRECTORY = savedState
    env.OTI_CRONTAB_LOCK_PATH = savedOverride
    env.OTI_CUTOVER_STATE_ROOT = savedRoot
  }
})

// ---------------------------------------------------------------------------
// 13 - 16 — THE INSTALLER'S ROOT-SIDE PREPARATION OF THE LOCK CANNOT BE AIMED
//           (Codex r24 CRITICAL)
//
// Round 23's installer ran `touch`, `chown` and `chmod` as root on a path inside a directory the
// unprivileged service user owns. All three follow symlinks, so that user could replace the lock
// file with a link to any path on the system and have the next install or upgrade hand it over.
//
// These four tests drive the SHIPPED `prepare_crontab_lock`, lifted out of
// scripts/lib/crontab-lock.sh and executed by a real bash against real files. `chown` is the only step this harness cannot perform
// (it is not root); it is recorded and asserted instead, which is how these tests observe that
// every root-side ownership change is `--no-dereference`.
// ---------------------------------------------------------------------------

/**
 * The SHIPPED preparation function, lifted out of scripts/lib/crontab-lock.sh rather than retyped
 * here — so a change to it changes what these tests execute, instead of quietly leaving them
 * testing a copy. It lived in scripts/install.sh until the library took it over; deploy.sh and update.sh now
 * prepare the same root-owned lock, from this same function, so the tests follow it.
 */
function installerPreparer(name = 'prepare_crontab_lock'): string {
  const lines = CRONTAB_LOCK_LIB_SRC.split('\n')
  const start = lines.indexOf(`${name}() {`)
  assert.notEqual(start, -1, `scripts/lib/crontab-lock.sh must define ${name}()`)
  const end = lines.indexOf('}', start)
  assert.ok(end > start, `${name}() must be closed by a \`}\` on its own line`)
  return lines.slice(start, end + 1).join('\n')
}

/**
 * The WHOLE preparation, which since the relocation is two files: the crontab library's own function plus
 * the cutover-namespace helpers it is built out of. The mechanism assertions below are asked of this
 * combined body, because "which primitive creates the lock directory" moved from a `mkdir` in
 * prepare_crontab_lock() into enter_service_subdir()'s walk — and a rule that kept looking only at
 * the first file would have started passing over a body that no longer contains the thing it is
 * about, which is the shape of a guard that has quietly stopped guarding.
 */
function preparationMechanismBody(): string {
  return [
    installerPreparer(),
    installerPreparer('prepare_legacy_crontab_lock'),
    shellFunctionFrom(CUTOVER_NAMESPACE_LIB_SRC, 'enter_service_subdir', 'scripts/lib/cutover-namespace.sh'),
    shellFunctionFrom(CUTOVER_NAMESPACE_LIB_SRC, 'ensure_cutover_root_dir', 'scripts/lib/cutover-namespace.sh'),
    shellFunctionFrom(CUTOVER_NAMESPACE_LIB_SRC, 'verify_held_lock', 'scripts/lib/cutover-namespace.sh'),
  ].join('\n')
}

/**
 * The same body with its comments and its operator-facing `die`/`warn` messages removed, so that a
 * claim about what it RUNS is not satisfied by what it says.
 */
function withoutCommentsOrMessages(body: string): string {
  return body.split('\n')
    .filter((l) => !l.trim().startsWith('#')) // comments
    .filter((l) => !l.trim().startsWith('"')) // the `die \` / `warn \` operator messages
    .join('\n')
}

type PreparerRun = { code: number | null; stdout: string; stderr: string; chowns: string[] }

/**
 * `<root>/state` plays the ROOT-OWNED cutover namespace, and the lock is one component beneath it —
 * which is what the shipped derivation produces from ${CUTOVER_ROOT_DIR}. The name is kept as
 * `state` so the plants these tests set up read the same as they did, and so the CONTROL in the
 * ownership test (round 23's placement, a lock file directly in a directory this user owns) is
 * still exactly one directory up.
 */
function preparerLockDir(root: string): string {
  return join(root, 'state', CRONTAB_LOCK_DIRNAME_EXPECTED)
}

async function runInstallerPreparer(
  root: string,
  opts: { stubs?: string[]; appUser?: string; errexit?: boolean; after?: string[] } = {},
): Promise<PreparerRun> {
  const chownLog = join(root, 'chown.log')
  writeFileSync(chownLog, '')
  const script = [
    // `errexit` IS AN OPTION HERE, and that is the point of one test below: the
    // entrypoints all set it, so a failed `exec` redirection ends them — but this LIBRARY must
    // refuse on its own terms, because that guarantee is the caller's and not its own.
    opts.errexit === false ? 'set -uo pipefail' : 'set -euo pipefail',
    // the probe in step 6 attempts the open AS ${APP_USER}; a harness that is not
    // root cannot become another account, and the shipped helper refuses when it cannot ask. So it
    // names itself and the probe answers with this account's own access(2).
    `APP_USER=${opts.appUser ?? '"$(id -un)"'}`,
    // THE SHIPPED COMPOSITION AND THE HELPERS IT IS BUILT OUT OF. The paths are no
    // longer assigned here: `crontab_lock_paths` composes them from the namespace root, so a change
    // to the derivation moves what these tests plant against instead of leaving them testing a copy.
    `CUTOVER_ROOT_DIR='${join(root, 'state')}'`,
    `source '${CRONTAB_LOCK_LIB}'`,
    `source '${CUTOVER_NAMESPACE_LIB}'`,
    'die() { printf \'DIE: %s\\n\' "$*" >&2; exit 1; }',
    'warn() { printf \'WARN: %s\\n\' "$*" >&2; }',
    // AND THE DIRECTORY IT WAS ISSUED FROM, because since the relocation the privileged operations name
    // SINGLE COMPONENTS resolved against a pinned cwd — `.` and `.crontab-reconcile.lock` — so the
    // operand alone no longer says which inode was aimed at. Recording $PWD keeps the census able to
    // tell the namespace root's own chown from the lock directory's.
    `chown() { printf '%s|cwd=%s\\n' "$*" "$PWD" >> '${chownLog}'; }`,
    // `chmod` is ensure_cutover_root_dir()'s, on the NAMESPACE ROOT and never on the lock paths —
    // recorded alongside the chowns so the "no chmod on the lock paths" rule stays measurable.
    `crontab_lock_paths "\${CUTOVER_ROOT_DIR}" '${join(root, 'legacy-state')}'`,
    ...(opts.stubs ?? []),
    'prepare_crontab_lock',
    'printf \'PREPARED=%s\\n\' "${CRONTAB_LOCK_FILE}"',
    'printf \'PINNED=%s\\n\' "$(LC_ALL=C stat -L -c \'%d:%i\' "/proc/self/fd/${CRONTAB_LOCK_FD}")"',
    ...(opts.after ?? []),
  ].join('\n')
  const { code, stdout, stderr } = await sh(script)
  return { code, stdout, stderr, chowns: readFileSync(chownLog, 'utf8').split('\n').filter(Boolean) }
}

/**
 * Every recorded ownership change on a LOCK PATH must be `--no-dereference` and must be to root.
 *
 * there is now one chown that is NOT on a lock path — ensure_cutover_root_dir()'s, which
 * takes ownership of the NAMESPACE ROOT itself, is aimed at `.` after that function has stepped into
 * it, and goes to the account the run executes as rather than to a literal root (the property is
 * "the privileged account that owns this install", asked with `id -u` for the same reason
 * prepare_crontab_lock asks it). It is allowed BY ITS OWN EXACT RECORD rather than by a pattern that
 * would also admit a chown of the lock, and the record includes the directory it was issued from.
 * The uid and gid are DERIVED from this process, never typed: this box's `ims` account is 999 and
 * CI's runner is not.
 */
function assertChownsNeverDereference(run: PreparerRun, namespaceRoot: string): void {
  const namespaceOwn = `${process.getuid?.()}:${process.getgid?.()} .|cwd=${namespaceRoot}`
  const onLockPaths = run.chowns.filter((c) => c !== namespaceOwn)
  assert.deepEqual(onLockPaths.filter((c) => !c.startsWith('-h root:root ')), [],
    'a root-side chown without -h dereferences a planted symlink — that IS the escalation, and it '
    + `is also how the service user came to own the lock file in the first place (records: ${run.chowns.join(' / ')})`)
}

test('[crontab-lock-fence] the shared library prepares the lock with symlink-proof primitives only', () => {
  // The three behavioural tests that follow prove the OUTCOME. This one names the mechanism, so
  // that a future edit which reaches the same outcome by a dereferencing route — the natural,
  // obvious route, and the one round 23 took — is refused here rather than only when someone
  // happens to plant a symlink.
  //
  // ASKED OF THE WHOLE PREPARATION, WHICH IS TWO FILES SINCE THE RELOCATION. The lock directory is created
  // by enter_service_subdir()'s walk, not by a `mkdir` in prepare_crontab_lock, so a rule that kept
  // reading only the first file would have started passing over a body that no longer contains the
  // thing it is about. The vacuity checks below are what hold that: each pattern is asked of a body
  // with that one primitive put back to its dereferencing form.
  const code = withoutCommentsOrMessages(preparationMechanismBody())

  assert.match(code, /if ! \(umask "\$\{mask\}"; mkdir "\$\{comp\}"\) 2>\/dev\/null; then/,
    'plain `mkdir` (never -p) of a SINGLE COMPONENT is what refuses to follow a symlink at the '
    + 'directory path: -p accepts a symlink to a directory and then everything after it runs inside '
    + 'the target')
  assert.match(code, /cd -P "\$\{comp\}"/,
    'and the walk steps into that component with `cd -P`, so no ancestor is ever named again')
  assert.match(code, /set -C/,
    'a noclobber redirection (O_CREAT|O_EXCL) is what refuses to follow one at the file path')
  assert.match(code, /exec \{CRONTAB_LOCK_FD\}<"\$\{CRONTAB_LOCK_FILENAME\}"/,
    'the lock is opened as a SINGLE COMPONENT from the pinned directory, and the descriptor is kept '
    + '— that is the pin the acquisition is taken on')

  // NO `chmod` AND NO `touch` ON THE LOCK PATHS. `chmod` appears once in this combined body, in
  // ensure_cutover_root_dir(), where it is applied to `.` — the NAMESPACE ROOT this process is
  // standing in after its own chdir — and that is the one place cutover-namespace.sh permits it and
  // says why. It is admitted by its exact statement, not by a pattern a chmod of a lock path would
  // also satisfy.
  const chmods = code.split('\n').map((l) => l.trim()).filter((l) => /(^|[^_\w])chmod\b/.test(l))
  assert.deepEqual(chmods, ['if ! chmod 711 . || ! chown "$(id -u):$(id -g)" .; then'],
    'chmod has no --no-dereference on Linux, so the only one allowed anywhere in this preparation is '
    + 'the namespace root\'s own, aimed at `.` after the chdir that pinned it')
  assert.doesNotMatch(code, /\b(touch|install)\b/,
    'touch follows symlinks, so it may not be RUN on these paths — the modes come from umask at '
    + 'creation instead')

  // `stat -L` IS NOW ABOUT THE OPERAND, NOT THE FLAG. Dereferencing is exactly what
  // makes `stat -L /proc/self/fd/N` an fstat of the OPEN FILE rather than a walk of a pathname, and
  // that is the only thing the descriptor checks can be built out of. So the rule is that every
  // `stat -L` operand is a /proc/self/fd/ magic link and nothing else.
  const dereferencingStats = code.split('\n').map((l) => l.trim())
    .filter((l) => /\bstat\b[^\n]*\s-L\b/.test(l))
  assert.ok(dereferencingStats.length >= 2,
    `the descriptor checks must be made with \`stat -L\` of a magic link: ${dereferencingStats.length}`)
  assert.deepEqual(dereferencingStats.filter((l) => !l.includes('/proc/self/fd/')), [],
    'a `stat -L` of anything but /proc/self/fd/N dereferences a pathname, which is what the lstat '
    + `checks exist to avoid: ${dereferencingStats.join(' / ')}`)
  assert.doesNotMatch(code, /chown(?! -h )(?! "\$\(id -u\))/,
    'every chown of a lock path must be --no-dereference; the namespace root\'s own is the exception '
    + 'and is aimed at `.`')

  // AND THE GUARD IS NOT VACUOUS: each of those patterns is asked of a body with that one primitive
  // put back to the form the finding was about, and each must then fail.
  const dereferencing = code
    .replace('if ! (umask "${mask}"; mkdir "${comp}") 2>/dev/null; then',
      'if ! (umask "${mask}"; mkdir -p "${built}") 2>/dev/null; then')
    .replace('set -C; : >', 'touch')
    .replace('exec {CRONTAB_LOCK_FD}<"${CRONTAB_LOCK_FILENAME}"',
      'exec {CRONTAB_LOCK_FD}<"${CRONTAB_LOCK_FILE}"')
  assert.doesNotMatch(dereferencing, /if ! \(umask "\$\{mask\}"; mkdir "\$\{comp\}"\) 2>\/dev\/null; then/)
  assert.match(dereferencing, /\btouch\b/)
  assert.doesNotMatch(dereferencing, /exec \{CRONTAB_LOCK_FD\}<"\$\{CRONTAB_LOCK_FILENAME\}"/)
  // …and the `stat -L` operand rule fires on a body that dereferences a pathname with it.
  const derefByName = `${code}\nx="$(LC_ALL=C stat -L -c '%d:%i' "\${CRONTAB_LOCK_FILE}")"`
  assert.notDeepEqual(
    derefByName.split('\n').map((l) => l.trim())
      .filter((l) => /\bstat\b[^\n]*\s-L\b/.test(l)).filter((l) => !l.includes('/proc/self/fd/')),
    [], 'the operand rule must still catch a `stat -L` of a pathname')
  // …and the chmod roster fires on a chmod of the lock path appended to the same body.
  const chmodOnLock = `${code}\nchmod 0644 "\${CRONTAB_LOCK_FILE}"`
  assert.notDeepEqual(
    chmodOnLock.split('\n').map((l) => l.trim()).filter((l) => /(^|[^_\w])chmod\b/.test(l)),
    chmods, 'the chmod roster must still catch a chmod of a lock path')
})

test('[crontab-lock-fence] the installer REFUSES a lock file replaced by a symlink, and never touches the target', async () => {
  const root = join(HARNESS, 'plant-file')
  const victim = join(root, 'victim-secret')
  const lockPath = join(preparerLockDir(root), '.crontab-reconcile.lock')
  await sh(`set -eu
rm -rf '${root}'
mkdir -p '${preparerLockDir(root)}'
chmod 0755 '${root}/state' '${preparerLockDir(root)}'
printf 'root-only-secret\\n' > '${victim}'
chmod 0600 '${victim}'
ln -s '${victim}' '${lockPath}'`)
  const before = statSync(victim)

  const run = await runInstallerPreparer(root)

  // THE ASSERTION, first: nothing reached the target. Not its contents, not its mode, not its
  // ownership, and it was not replaced. Round 23's `touch` + `chown ${APP_USER}` + `chmod 0664`
  // changed all three, which is the whole of the finding.
  const after = statSync(victim)
  assert.equal(readFileSync(victim, 'utf8'), 'root-only-secret\n')
  assert.equal(after.mode, before.mode, 'the target keeps its mode — no chmod followed the link')
  assert.equal(after.uid, before.uid, 'and its owner — no chown followed the link')
  assert.equal(after.ino, before.ino, 'and its inode — it was not replaced')
  assertChownsNeverDereference(run, join(root, 'state'))
  assert.ok(lstatSync(lockPath).isSymbolicLink(),
    'the plant is still a symlink: nothing was written through it, and nothing overwrote it')

  // …and the install stops, rather than carrying on with a lock it could not establish.
  assert.equal(run.code, 1, `the installer must refuse this path: ${run.stdout}${run.stderr}`)
  assert.match(run.stderr, /is not a regular file/)
  assert.ok(run.stderr.includes(lockPath), 'and must name the path it refused')
})

test('[crontab-lock-fence] the installer never CREATES the file a planted lock symlink points at', async () => {
  const root = join(HARNESS, 'plant-dangling')
  const target = join(root, 'would-be-created')
  await sh(`set -eu
rm -rf '${root}'
mkdir -p '${preparerLockDir(root)}'
chmod 0755 '${root}/state' '${preparerLockDir(root)}'
ln -s '${target}' '${join(preparerLockDir(root), '.crontab-reconcile.lock')}'`)

  const run = await runInstallerPreparer(root)

  // A DANGLING plant is the case a `[ -e ]` guard reads as "missing" and creates. The creation is
  // O_CREAT|O_EXCL, which fails with EEXIST on the symlink itself rather than creating the target.
  assert.equal(run.code, 1, `the installer must refuse: ${run.stdout}${run.stderr}`)
  assert.equal(existsSync(target), false,
    'a dangling lock symlink must not be turned into a root-owned file wherever it points — that '
    + 'is a root-side create at an attacker-chosen path')
  assertChownsNeverDereference(run, join(root, 'state'))
})

test('[crontab-lock-fence] the installer REFUSES a lock DIRECTORY replaced by a symlink, and writes nothing inside it', async () => {
  const root = join(HARNESS, 'plant-dir')
  const victimDir = join(root, 'victim-dir')
  await sh(`set -eu
rm -rf '${root}'
mkdir -p '${root}/state' '${victimDir}'
chmod 0755 '${root}/state'
: > '${victimDir}/only-file'
chmod 0700 '${victimDir}'
ln -s '${victimDir}' '${preparerLockDir(root)}'`)
  const before = statSync(victimDir)

  const run = await runInstallerPreparer(root)

  // THE ASSERTION, first. `mkdir -p` would have SUCCEEDED here — a symlink to a directory satisfies
  // it — and everything after it would then have run INSIDE the target. Plain `mkdir` fails with
  // EEXIST, so the target gains no entry at all.
  assert.deepEqual(readdirSync(victimDir), ['only-file'],
    'no lock file may appear inside the directory a planted symlink points at')
  assert.equal(statSync(victimDir).mode, before.mode, 'and its mode is untouched')
  assertChownsNeverDereference(run, join(root, 'state'))

  assert.equal(run.code, 1, `the installer must refuse: ${run.stdout}${run.stderr}`)
  // The walk's own refusal, not prepare_crontab_lock's: since the relocation the lock DIRECTORY is created
  // by enter_service_subdir(), whose plain `mkdir` fails with EEXIST on the plant and whose lstat
  // then reports what is really there.
  assert.match(run.stderr, /exists and is a symbolic link, not a directory/)
  assert.ok(run.stderr.includes(preparerLockDir(root)), 'and must name the path it refused')
})

test('[crontab-lock-fence] the prepared lock cannot be replaced from a directory the service user cannot write', async () => {
  assert.notEqual(process.getuid?.(), 0,
    'this test models the service user with the ordinary DAC write check, which does not apply to '
    + 'root — run the unit tests as an unprivileged user')

  const root = join(HARNESS, 'ownership')
  await sh(`rm -rf '${root}' && mkdir -p '${root}/state' && chmod 0755 '${root}/state'`)
  const lockDir = preparerLockDir(root)
  const lockFile = join(lockDir, '.crontab-reconcile.lock')

  const run = await runInstallerPreparer(root)
  assert.equal(run.code, 0, `preparation must succeed on a clean namespace root: ${run.stdout}${run.stderr}`)
  // PRECONDITION, DERIVED: the preparation composed the path this test is about, and pinned a
  // descriptor on it. Without this the assertions below could be about a directory nothing prepared.
  assert.match(run.stdout, new RegExp(`^PREPARED=${lockFile}$`, 'm'),
    `the preparation must have composed exactly this lock: ${run.stdout}`)
  assert.match(run.stdout, new RegExp(`^PINNED=${statSync(lockFile).dev}:${statSync(lockFile).ino}$`, 'm'),
    'and the descriptor it pinned must be that file\'s own inode, read back through '
    + `/proc/self/fd/N: ${run.stdout}`)
  assert.ok(statSync(lockFile).isFile(), 'the lock file is a plain file the installer created')
  assert.equal(statSync(lockDir).mode & 0o022, 0,
    'the lock directory is not group- or other-writable — that mode IS the protection')
  assert.notEqual(statSync(lockDir).mode & 0o001, 0,
    'and it IS traversable by other accounts, or the application could never open the lock inside '
    + 'it and could not join this exclusion at all')
  // THE OPERANDS ARE SINGLE COMPONENTS RESOLVED AGAINST THE PINNED CWD, never pathnames
  // `.` is the directory the walk landed in; `.crontab-reconcile.lock` is the entry
  // inside it. A pathname here would re-resolve every ancestor the walk had just proved.
  assert.deepEqual(run.chowns, [
    `${process.getuid?.()}:${process.getgid?.()} .|cwd=${join(root, 'state')}`,
    `-h root:root .|cwd=${lockDir}`,
    `-h root:root .crontab-reconcile.lock|cwd=${lockDir}`,
  ],
  'the namespace root is taken by the account that owns the install; both lock paths are taken with '
  + '--no-dereference, as SINGLE COMPONENTS from a pinned directory, and neither is ever chowned to '
  + 'the service user — which is what round 23 did on every re-run')

  // The service user's position, modelled by the same permission check a root-owned 0755 directory
  // produces for it: a directory this process may not write.
  const inode = statSync(lockFile).ino
  await sh(`: > '${root}/state/decoy' && chmod 0555 '${lockDir}'`)
  try {
    for (const attempt of [
      `rm -f '${lockFile}'`,
      `ln -sfn /etc/passwd '${lockFile}'`,
      `mv '${root}/state/decoy' '${lockFile}'`,
      `touch '${lockDir}/some-other-entry'`,
    ]) {
      const { code } = await sh(attempt)
      assert.notEqual(code, 0, `the service user must be refused: ${attempt}`)
    }
    assert.equal(statSync(lockFile).ino, inode,
      'the lock is still the same inode, so the exclusion still names the same object')
    assert.ok(statSync(lockFile).isFile(), 'and it is still a regular file, not a link to one')

    // CONTROL — the SAME four attempts against round 23's placement, the lock file directly in the
    // state directory this user owns. They succeed. Without this the refusals above could be four
    // broken commands rather than a permission boundary, and the placement above could be doing
    // nothing at all.
    const beside = join(root, 'state', '.crontab-reconcile.lock')
    await sh(`: > '${beside}'`)
    const { code: replaced } = await sh(`rm -f '${beside}' && ln -sfn /etc/passwd '${beside}'`)
    assert.equal(replaced, 0,
      'the old placement IS replaceable by this user — which is the finding, and why the lock '
      + 'moved into a directory the user cannot write')
    assert.ok(lstatSync(beside).isSymbolicLink())
  } finally {
    await sh(`chmod 0755 '${lockDir}'`)
  }
})

// ---------------------------------------------------------------------------
// 17 — LOAD-BEARING: the process that contends for this lock is the one this run BUILT
//
// The exclusion above is one flock on one inode, and it excludes exactly one thing: an application
// process that locks the same inode. `systemctl enable --now` did not deliver that on the only run
// where it matters. `--now` is `start`, and `start` on a unit that is ALREADY RUNNING is a no-op;
// `daemon-reload` changes only what the NEXT start reads. So an upgrade left the pre-upgrade
// process alive on the previous bundle, previous environment and previous lock path — or no lock at
// all — and the installer then went on to take the NEW lock and rewrite the crontab beside it.
//
// r25 answered that with `enable` + `restart`. A LATER MERGE REMOVED THE RESTART AND
// KEPT THE FINDING, because the structure it merged into does not have the defect and a restart in
// it would be a regression:
//
//   • `upgrade_in_place` returns true merely on /etc/systemd/system/<unit> EXISTING, so any host
//     with a running service takes the cutover path;
//   • that path `systemctl stop`s the unit, stops the legacy launchers and REFUSES to continue
//     while ${APP_PORT} is still bound, all before the migration;
//   • so `systemctl start` acts on a stopped unit, which is what `restart` would have made it;
//   • and a `restart` here would bounce the process the health check is about to interrogate.
//
// What the installer must still not do is take the crontab lock without knowing WHICH process is
// on the port. That is now proved by fetching /_next/static/<BUILD_ID>/ — a route only the process
// whose own build id is that one serves — which is strictly stronger than r25's `systemctl
// is-active`, and answers precisely the case is-active could not: a predecessor still holding the
// port. `APP_SERVICE_ON_NEW_BUILD` carries that proof to section 16, and these tests are about
// the two halves of it — that the flag CANNOT be raised without the proof, and that the crontab
// section refuses to open the lock while it is down.
//
// The measurements that produced the original finding, on this host, systemd 257, against a
// scratch unit in /run/systemd/system, are kept because they are why the ordering below matters:
//   systemctl start   on an ACTIVE unit   -> MainPID UNCHANGED   (nothing was replaced)
//   systemctl restart on an ACTIVE unit   -> MainPID CHANGED     (the process is the new build)
//   systemctl restart on an INACTIVE unit -> exit 0, becomes active (so `--now` buys nothing)
// ---------------------------------------------------------------------------

/**
 * The shipped block that turns the build proof into permission to lock, lifted rather than
 * re-typed: `if $NEW_BUILD_SERVING; then` through its closing `fi`.
 */
function buildProofArmingBlock(): { block: string; from: number; to: number } {
  const lines = INSTALL_SH.split('\n')
  const from = lines.findIndex((l) => l === 'if $NEW_BUILD_SERVING && $APP_SERVICE_LISTENER_PROVED; then')
  assert.notEqual(from, -1,
    'scripts/install.sh must gate the point of no return on BOTH proofs: the build identity of the '
    + 'tree on the port, and the listener being this unit\'s own process')
  const to = lines.findIndex((l, i) => i > from && l === 'fi')
  assert.notEqual(to, -1, 'that block must be closed')
  return { block: lines.slice(from, to + 1).join('\n'), from, to }
}

test('[crontab-lock-fence] the crontab guard flag is armed ONLY by the proof that THIS build is serving', async () => {
  const lines = INSTALL_SH.split('\n')
  const { block, from, to } = buildProofArmingBlock()

  // (a) THERE IS EXACTLY ONE PLACE THAT RAISES IT, AND IT IS INSIDE THAT BLOCK. An assignment
  //     anywhere else — including one added later "for the non-upgrade path" — would hand the
  //     crontab section permission that no proof backs, which is the whole finding.
  const raises = lines
    .map((l, i) => [l, i] as [string, number])
    .filter(([l]) => /^\s*APP_SERVICE_ON_NEW_BUILD=true\s*$/.test(l))
  assert.equal(raises.length, 1,
    `exactly one line may set APP_SERVICE_ON_NEW_BUILD=true; found ${raises.length} at lines `
    + `${JSON.stringify(raises.map(([, i]) => i + 1))}`)
  assert.ok(raises[0][1] > from && raises[0][1] < to,
    `that line must be inside the $NEW_BUILD_SERVING block (${from + 1}..${to + 1}), and is at `
    + `${raises[0][1] + 1}`)
  assert.match(block, /APP_SERVICE_ON_NEW_BUILD=true/,
    'the lifted block must be the one under test')

  // (b) AND IT REALLY IS THE GATE — the shipped lines, run. Each proof is withheld in turn, and
  //     BOTH cases must leave the flag down. The second one is round 26's finding: a listener that
  //     serves the newly built tree without being the unit's process passes the asset fetch and
  //     has no $STATE_DIRECTORY, so it would resolve a different lock file entirely.
  const prelude = 'set -euo pipefail\nPAST_POINT_OF_NO_RETURN=false\nAPP_SERVICE_ON_NEW_BUILD=false\n'
  const report = '\necho "flag=${APP_SERVICE_ON_NEW_BUILD}"'
  const withheld: Array<[string, string]> = [
    ['neither proof', 'NEW_BUILD_SERVING=false\nAPP_SERVICE_LISTENER_PROVED=false'],
    ['no build proof', 'NEW_BUILD_SERVING=false\nAPP_SERVICE_LISTENER_PROVED=true'],
    ['no listener proof', 'NEW_BUILD_SERVING=true\nAPP_SERVICE_LISTENER_PROVED=false'],
  ]
  for (const [what, vars] of withheld) {
    const unproved = await sh(`${prelude}${vars}\n${block}${report}`)
    assert.equal(unproved.code, 0, unproved.stderr)
    assert.match(unproved.stdout, /flag=false/,
      `with ${what}, the crontab guard must NOT be armed — moving the assignment out of the if, or `
      + 'dropping either conjunct, would make this read true')
  }

  // (c) CONTROL. With both proofs, the same shipped lines raise it — so (b) is a gate and not a
  //     block that never assigns anything.
  const proved = await sh(
    `${prelude}NEW_BUILD_SERVING=true\nAPP_SERVICE_LISTENER_PROVED=true\n${block}${report}`)
  assert.equal(proved.code, 0, proved.stderr)
  assert.match(proved.stdout, /flag=true/)
})

test('[crontab-lock-fence] the predecessor is stopped, the new build is started, and only then is it proved', async () => {
  const lines = INSTALL_SH.split('\n')
  const at = (re: RegExp, what: string) => {
    const i = lines.findIndex((l) => re.test(l))
    assert.notEqual(i, -1, `scripts/install.sh no longer has the ${what} line`)
    return i
  }
  const build = at(/^\s*npm run build --prefix "\$\{APP_DIR\}"/, 'build')
  // The CUTOVER stop, not the several `systemctl stop` lines inside the adoption and trap
  // helpers — those are declared far above and would make this ordering read backwards. The
  // cutover site is the only one the installer ANNOUNCES, so the announcement is the anchor.
  const stop = at(/^\s*info "systemctl stop \$\{APP_NAME\}\.service"$/, 'cutover stop')
  assert.match(INSTALL_SH.split('\n')[stop + 1], /^\s*systemctl stop "\$\{APP_NAME\}\.service"/,
    'the announced cutover stop must be followed by the stop itself')
  const unit = at(/^cat > "\/etc\/systemd\/system\/\$\{APP_NAME\}\.service"/, 'unit heredoc')
  const start = at(/^systemctl start "\$\{APP_NAME\}\.service"$/, 'service start')
  const proof = at(/^\s*NEW_BUILD_SERVING=true$/, 'build proof')
  const listener = at(/^\s*APP_SERVICE_LISTENER_PROVED=true$/, 'listener proof')
  const arm = at(/^\s*APP_SERVICE_ON_NEW_BUILD=true$/, 'guard arming')
  const guard = at(/^\[\[ "\$\{APP_SERVICE_ON_NEW_BUILD:-false\}" == "true" \]\]/, 'crontab guard')
  const open = at(/^with_crontab_lock bootstrap_managed_crontab_block_locked/, 'lock acquisition')

  // AND THE CRON FENCE IS BELOW THE STOP, which is round 26's other half: fencing it above the
  // stop is a read-modify-write racing a browser-triggered reconciliation that the flock cannot
  // exclude on its first rollout, because the predecessor was built before the flock existed.
  const drained = at(/^\s*success "Nothing is serving \$\{APP_NAME\} any more\."$/, 'drain proof')
  // The CUTOVER fence, not the adoption path's — that one is declared far above and calls the same
  // function for a predecessor this run has just re-stopped.
  const cutoverFences = lines
    .map((l, i) => [l, i] as [string, number])
    .filter(([l, i]) => /^\s*fence_cron$/.test(l) && i > stop)
  assert.equal(cutoverFences.length, 1,
    'exactly one cutover fence_cron call, and it must be the one below the drain; found at '
    + JSON.stringify(cutoverFences.map(([, i]) => i + 1)))
  const fence = cutoverFences[0][1]

  // THE ORDER THE WHOLE PROTOCOL RESTS ON. The build is produced while the predecessor still
  // serves; the predecessor is then stopped and the port proved free; only then is the crontab
  // fenced; the unit is rewritten; the new process is started, PROVED to be this build and PROVED
  // to be this unit's; only then may the crontab lock be taken.
  const order = { build, stop, drained, fence, unit, start, proof, listener, arm, guard, open }
  assert.ok(build < stop && stop < drained && drained < fence && fence < unit
    && unit < start && start < proof && proof < listener && listener < arm
    && arm < guard && guard < open,
    'the order must be build -> stop -> drain -> fence-cron -> unit -> start -> build-proof -> '
    + 'listener-proof -> arm -> guard -> lock, and is ' + JSON.stringify(order))


  // AND `enable --now` IS STILL NOT HOW THE SERVICE COMES UP. Its `--now` is a `start`, which does
  // nothing to a running process — the original finding, and the reason enable and start are two
  // statements here. Comments may DISCUSS it; no command line may BE it.
  const enableNow = lines
    .map((l, i) => [l, i] as [string, number])
    .filter(([l]) => /(^|[;&|]\s*)systemctl\s+enable\s+--now\b/.test(l.replace(/^\s+/, ''))
      && !/^\s*#/.test(l))
  assert.deepEqual(enableNow, [],
    '`enable --now` must not be a command in this installer: its `--now` is a `start`, which does '
    + `nothing to an already-running process. Found at lines ${JSON.stringify(enableNow.map(([, i]) => i + 1))}`)

  // A RUN THAT CANNOT SAY WHICH BUILD ANSWERED DOES NOT REACH ANY OF THIS. The else branch of the
  // build proof dies, so there is no path from "something answered the port" to the crontab lock.
  const proofElse = lines.slice(build, guard).find((l) => /^\s*die "Something answered /.test(l))
  assert.ok(proofElse,
    'an unproved build must die between the health check and the crontab section, not warn')
  assert.match(proofElse!, /predecessor still holding port/,
    'and the message must name the case the proof exists for')
})

test('[crontab-lock-fence] the crontab section REFUSES to take the lock unless the build proof passed', async () => {
  const lines = INSTALL_SH.split('\n')
  const guardLine = lines.findIndex(
    (l) => /^\[\[ "\$\{APP_SERVICE_ON_NEW_BUILD:-false\}" == "true" \]\]/.test(l))
  assert.notEqual(guardLine, -1, 'scripts/install.sh no longer has the crontab ordering guard')

  // The guard is not decoration: run the SHIPPED line with the flag as an unproved run would leave
  // it, and it must refuse.
  const guard = lines[guardLine] + '\n' + lines[guardLine + 1]
  const prelude = 'set -euo pipefail\ndie() { echo "DIE: $*" >&2; exit 9; }\n'
  const refused = await sh(`${prelude}APP_SERVICE_ON_NEW_BUILD=false\n${guard}\necho REACHED-THE-LOCK`)
  assert.equal(refused.code, 9, `an unproved run must not reach the lock: ${refused.stderr}`)
  assert.doesNotMatch(refused.stdout, /REACHED-THE-LOCK/)
  assert.match(refused.stderr, /ordering bug in the installer itself/,
    'and it must say this is an installer ordering bug, not something an operator did')
  assert.match(refused.stderr, /crontab lock/,
    'the message must say what the refusal is protecting')

  // AND AN UNSET FLAG REFUSES TOO, not just a false one. Deleting the declaration is the likeliest
  // way this comes undone, and `set -u` would abort on a bare expansion — the `:-false` default is
  // what makes the refusal happen with a message instead.
  const unset = await sh(`${prelude}${guard}\necho REACHED-THE-LOCK`)
  assert.equal(unset.code, 9, unset.stderr)
  assert.match(unset.stderr, /APP_SERVICE_ON_NEW_BUILD='unset'/,
    'the refusal must report the flag as unset, so the default is doing the refusing')

  // CONTROL — with the flag raised, the same line falls through. Without this the refusal above
  // could be a broken line rather than a guard.
  const allowed = await sh(`${prelude}APP_SERVICE_ON_NEW_BUILD=true\n${guard}\necho REACHED-THE-LOCK`)
  assert.equal(allowed.code, 0, allowed.stderr)
  assert.match(allowed.stdout, /REACHED-THE-LOCK/)
})

// ---------------------------------------------------------------------------
// 15 — LOAD-BEARING: a reconciliation committing between a cutover SNAPSHOT and its
//      RESTORE is not lost
//
// This is Codex r26's HIGH stated as an experiment rather than as an argument. The cutover reads
// the crontab, backs the reading up verbatim, writes a commented-out copy over it, and much later
// restores the backup. If an application reconciliation can commit ANYWHERE in that window, its
// block is inside a crontab the cutover is about to overwrite and outside the backup the cutover
// will restore: the settings rows and the UI go on saying the job is enabled and nothing is
// scheduled to run it, with no error anywhere.
//
// The window is opened FOR REAL here: a `crontab` shim parks the cutover's write between the
// snapshot and the replacement, and the application is asked to save a schedule at exactly that
// instant. Both directions are run — the shipped `fence_cron`, which must refuse the application;
// and `fence_cron_locked` invoked directly, which is the body WITHOUT the lock and is precisely
// what all fourteen of round 25's exceptions were. The second is the mutation route for the first,
// and it is executed rather than described.
// ---------------------------------------------------------------------------

/** A shell function lifted out of a shipped script by name, so the tests run what ships. */
function shellFunctionFrom(src: string, name: string, where: string): string {
  const lines = src.split('\n')
  const start = lines.indexOf(`${name}() {`)
  assert.notEqual(start, -1, `${where} must define ${name}()`)
  const end = lines.indexOf('}', start)
  assert.ok(end > start, `${name}() must be closed by a \`}\` on its own line`)
  return lines.slice(start, end + 1).join('\n')
}

const CUTOVER_DIR = join(HARNESS, 'cutover')
const CUTOVER_BIN = join(HARNESS, 'cutover-bin')
const CUTOVER_BACKUP = join(CUTOVER_DIR, 'crontab-appuser.bak')
mkdirSync(CUTOVER_DIR, { recursive: true })
mkdirSync(CUTOVER_BIN, { recursive: true })

// The entrypoints call `crontab -u <user> …`, which the application never does, so they get their
// own shim — writing the SAME crontab file, journal and gate as the application's, because the
// whole point is that the two writers are contending for one artefact.
writeFileSync(join(CUTOVER_BIN, 'crontab'), `#!/bin/sh
if [ "$1" = "-u" ]; then shift 2; fi
if [ "$1" = "-l" ]; then
  if [ -f '${CRONTAB_FILE}' ]; then cat '${CRONTAB_FILE}'; fi
  exit 0
fi
src="$1"
if [ -f '${WRITE_GATE}' ]; then
  rm -f '${WRITE_GATE}'
  timeout ${FIFO_CHILD_BOUND_S} sh -c "echo parked > '${READY_FIFO}'" || exit 124
  timeout ${FIFO_CHILD_BOUND_S} head -n 1 '${GO_FIFO}' > /dev/null || exit 124
fi
if [ "$src" = "-" ]; then cat > '${CRONTAB_FILE}'; else cat "$src" > '${CRONTAB_FILE}'; fi
`)
chmodSync(join(CUTOVER_BIN, 'crontab'), 0o755)

/**
 * A bash program built out of the SHIPPED entrypoint's own functions.
 *
 * `extraFunctions` lifts further bodies by name; `mutate` is applied to the assembled prelude, and
 * is how the tests below run a body with one line changed back to what it was before a fix — the
 * route, executed, rather than a description of it.
 */
function cutoverProgram(
  body: string,
  opts: { extraFunctions?: string[]; mutate?: (src: string) => string } = {},
): string {
  const program = [
    'set -uo pipefail',
    `PATH='${CUTOVER_BIN}':"$PATH"`,
    'IMS_CRONTAB_LOCK_WAIT_SECONDS=30',
    `source '${CRONTAB_LOCK_LIB}'`,
    'APP_USER=appuser',
    `DATA_DIR='${CUTOVER_DIR}'`,
    `CRON_BACKUP='${CUTOVER_BACKUP}'`,
    'FENCE_FILE="$(dirname "${CRON_BACKUP}")/DEPLOY-FENCED"',
    'CRON_FENCED=false',
    'CRON_BACKUP_CREATED=false',
    'info(){ :; }; success(){ :; }; warn(){ :; }',
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    shellFunctionFrom(INSTALL_SH, 'fsync_path', 'scripts/install.sh'),
    shellFunctionFrom(INSTALL_SH, 'ensure_fence_marker_dir', 'scripts/install.sh'),
    shellFunctionFrom(INSTALL_SH, 'publish_cron_backup', 'scripts/install.sh'),
    shellFunctionFrom(INSTALL_SH, 'fence_cron_locked', 'scripts/install.sh'),
    shellFunctionFrom(INSTALL_SH, 'fence_cron', 'scripts/install.sh'),
    shellFunctionFrom(INSTALL_SH, 'unfence_cron_locked', 'scripts/install.sh'),
    shellFunctionFrom(INSTALL_SH, 'unfence_cron', 'scripts/install.sh'),
    ...(opts.extraFunctions ?? []).map((name) => shellFunctionFrom(INSTALL_SH, name, 'scripts/install.sh')),
    // LAST, because the preparation calls `die` and the definition above is where it comes from.
    ...shellLockPreparationLines(),
  ].join('\n')
  const prelude = opts.mutate ? opts.mutate(program) : program
  assert.notEqual(prelude, opts.mutate ? program : null,
    'a mutation that changes nothing would make the control it is a control for vacuous')
  return `${prelude}\n${body}`
}

const CUTOVER_ORIGINAL = '# an operator line the cutover must put back\n*/5 * * * * /usr/bin/true\n'

/**
 * Run the cutover's fence with its write PARKED between the snapshot and the replacement, and ask
 * the application to commit a schedule change while it is parked.
 */
async function reconcileInsideTheCutoverWindow(fenceCall: string) {
  writeFileSync(CRONTAB_FILE, CUTOVER_ORIGINAL)
  rmSync(CUTOVER_BACKUP, { force: true })
  writeFileSync(WRITE_GATE, '')

  const fence = spawn('bash', ['-c', cutoverProgram(fenceCall)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let fenceErr = ''
  fence.stderr.on('data', (c) => { fenceErr += String(c) })
  fence.stdout.on('data', () => {})
  await awaitFifo(READY_FIFO)

  // THE WINDOW. The snapshot has been taken and backed up; the replacement has not landed.
  process.env.OTI_CRONTAB_LOCK_WAIT_MS = '100'
  const saved = await saveBackup(true)
  delete process.env.OTI_CRONTAB_LOCK_WAIT_MS
  const crontabDuringWindow = crontabText()

  await releaseFifo(GO_FIFO)
  const fenceCode = await awaitExit(fence, 'the cutover fence parked mid-write')

  const restore = await sh(cutoverProgram('CRON_FENCED=true\nunfence_cron'))
  return { saved, crontabDuringWindow, fenceCode, fenceErr, restore, final: crontabText() }
}

test('[crontab-lock-fence] a reconciliation cannot commit between a cutover SNAPSHOT and its RESTORE', async () => {
  const run = await reconcileInsideTheCutoverWindow('fence_cron')

  assert.equal(run.fenceCode, 0, `the shipped fence must complete:\n${run.fenceErr}`)

  // THE PROPERTY. The application was asked to save inside the window and was REFUSED — it did not
  // even snapshot the settings, so there is no committed schedule for the restore to discard.
  assert.equal(run.saved.status, 'post-commit-failed',
    `a save inside the cutover window must be refused, and it returned ${JSON.stringify(run.saved)}`)
  assert.equal(run.saved.status === 'post-commit-failed' && run.saved.step, 'scheduler')
  assert.match(run.saved.status === 'post-commit-failed' ? run.saved.error : '',
    /Another crontab reconciliation is still running/)
  assert.equal(snapshots.length, 0,
    'the reconciliation must not even read the settings while the cutover holds the lock')
  assert.equal(run.crontabDuringWindow, CUTOVER_ORIGINAL,
    'and nothing may have been written into the crontab inside the window')

  // The fence really did happen — this is not a run in which nothing was exercised.
  assert.equal(run.restore.code, 0, `the restore must complete:\n${run.restore.stderr}`)
  assert.equal(run.final, CUTOVER_ORIGINAL,
    'and the restore puts back exactly what the snapshot read, byte for byte')
  assert.equal(backupLineInstalled(), false,
    'the refused save left no block; the crontab and the settings agree because the save FAILED')
})

test('[crontab-lock-fence] MUTATION: without the lock, the same window loses the reconciliation silently', async () => {
  // THE ROUTE, RUN. `fence_cron_locked` is the shipped body with the acquisition removed — exactly
  // the shape every one of round 25's fourteen exceptions had, and exactly what deploy.sh and
  // update.sh did until the library took it over. If this test ever starts reporting the same outcome as the one
  // above, the lock has stopped excluding anything and the test above has gone vacuous.
  const run = await reconcileInsideTheCutoverWindow('fence_cron_locked')

  assert.equal(run.fenceCode, 0, `the unlocked body must complete too:\n${run.fenceErr}`)

  // The application is NOT refused: it takes the lock nobody is holding, commits, and writes its
  // block into the crontab the cutover has already snapshotted.
  assert.deepEqual(run.saved, { status: 'saved' },
    'without the lock the save succeeds — that is the whole defect: it reports success')
  assert.match(run.crontabDuringWindow, /\$BASE_URL\/backup"/,
    'and its block really did reach the crontab inside the window')

  // …and then the cutover's replacement overwrites it, and the restore puts back a snapshot taken
  // BEFORE it. The row says enabled. Nothing is scheduled. Nothing reported an error.
  assert.equal(run.restore.code, 0, `the restore must complete:\n${run.restore.stderr}`)
  assert.equal(run.final, CUTOVER_ORIGINAL)
  assert.equal(backupLineInstalled(), false,
    'THE LOST UPDATE: the save returned `saved`, and the schedule it committed is not in the crontab')
})

// ---------------------------------------------------------------------------
// 16 — LOAD-BEARING: a listener that serves the new build but is NOT the unit's process
//      does not arm the crontab guard
//
// Codex r26's second HIGH. The asset fetch proves the tree; it cannot prove the process. A
// same-build process launched straight out of the app directory after the port was drained wins
// the bind while `systemctl start` returns for a unit that then fails to bind — and, not being the
// unit's child, it has no $STATE_DIRECTORY, so lib/crontab-reconcile-lock.ts resolves its lock
// under `process.cwd()` instead. The installer would then hold an exclusive lock on one inode
// while the application held one on another.
//
// The shipped `prove_listener_belongs_to_unit` is executed against REAL processes and REAL /proc
// entries; only `systemctl` and `ss` are doubled, because they are the two answers this host
// cannot be made to give on demand.
// ---------------------------------------------------------------------------

const PROOF_BIN = join(HARNESS, 'proof-bin')
const PROOF_STATE = join(HARNESS, 'proof-state')
mkdirSync(PROOF_BIN, { recursive: true })
mkdirSync(join(PROOF_STATE, 'locks'), { recursive: true })

writeFileSync(join(PROOF_BIN, 'systemctl'), `#!/bin/sh
if [ "$1" = "is-active" ]; then exit "\${FAKE_IS_ACTIVE:-0}"; fi
if [ "$1" = "show" ]; then
  case "$*" in
    *MainPID*) printf '%s\\n' "\${FAKE_MAIN_PID}" ;;
    *ControlGroup*) printf '%s\\n' "\${FAKE_CGROUP}" ;;
  esac
  exit 0
fi
exit 0
`)
writeFileSync(join(PROOF_BIN, 'ss'), `#!/bin/sh
if [ -n "\${FAKE_LISTENER_PID}" ]; then
  printf 'LISTEN 0 511 *:%s *:* users:(("node",pid=%s,fd=21))\\n' "\${FAKE_PORT}" "\${FAKE_LISTENER_PID}"
fi
# A second row on the same port that \`ss\` could not attribute to any pid — what a socket held by
# a process this reader cannot see looks like, and what SO_REUSEPORT makes dangerous.
if [ -n "\${FAKE_UNATTRIBUTED_ROW}" ]; then
  printf 'LISTEN 0 511 *:%s *:*\\n' "\${FAKE_PORT}"
fi
`)
chmodSync(join(PROOF_BIN, 'systemctl'), 0o755)
chmodSync(join(PROOF_BIN, 'ss'), 0o755)

function listenerProofProgram(): string {
  return [
    'set -uo pipefail',
    `PATH='${PROOF_BIN}':"$PATH"`,
    'APP_NAME=app',
    'APP_PORT="${FAKE_PORT}"',
    `DATA_DIR='${PROOF_STATE}'`,
    `CRONTAB_LOCK_FILE='${join(CUTOVER_ROOT, 'locks', '.crontab-reconcile.lock')}'`,
    // The listener proof's refusal message names it (the relocation: the lock no longer lives under the
    // StateDirectory, and the message says which build resolves it where).
    `CUTOVER_ROOT_DIR='${CUTOVER_ROOT}'`,
    shellFunctionFrom(INSTALL_SH, 'process_is_in_cgroup', 'scripts/install.sh'),
    shellFunctionFrom(INSTALL_SH, 'effective_state_directory', 'scripts/install.sh'),
    shellFunctionFrom(INSTALL_SH, 'prove_listener_belongs_to_unit', 'scripts/install.sh'),
    'if prove_listener_belongs_to_unit; then',
    '  echo "PROVEN=${LISTENER_PIDS}"',
    'else',
    '  echo "UNPROVEN=${LISTENER_PROOF_REASON}"',
    'fi',
  ].join('\n')
}

function runListenerProof(env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const assignments = Object.entries(env)
    .map(([k, v]) => `${k}='${v}'`)
    .join('\n')
  return sh(`${assignments}\nexport ${Object.keys(env).join(' ')}\n${listenerProofProgram()}`)
}

function cgroupOf(pid: number): string {
  const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').filter(Boolean)[0]
  return line.split(':').slice(2).join(':')
}

test('[crontab-lock-fence] a listener serving the new build that is NOT the unit\'s process is refused', async () => {
  const ownCgroup = cgroupOf(process.pid)
  const initCgroup = cgroupOf(1)
  assert.notEqual(ownCgroup, initCgroup,
    'precondition: this process and pid 1 must be in different control groups, or the impostor '
    + 'case below cannot be constructed')

  const spawnListener = (stateDirectory?: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (stateDirectory === undefined) delete env.STATE_DIRECTORY
    else env.STATE_DIRECTORY = stateDirectory
    return spawn('sleep', ['120'], { env, stdio: ['ignore', 'ignore', 'ignore'] })
  }

  const impostor = spawnListener(undefined)
  const insider = spawnListener(`${PROOF_STATE}:/var/lib/something-else`)
  const wrongState = spawnListener('/var/lib/somewhere-else')
  const noState = spawnListener(undefined)
  try {
    const base = { FAKE_PORT: '3000' }

    // (a) THE FINDING ITSELF. The unit is active with a MainPID inside its own control group, and
    //     the process on the port is a real one that is NOT in that control group.
    const outsider = await runListenerProof({
      ...base, FAKE_MAIN_PID: '1', FAKE_CGROUP: initCgroup, FAKE_LISTENER_PID: String(impostor.pid),
    })
    assert.match(outsider.stdout, /^UNPROVEN=/m,
      `a listener outside the unit's control group must not be proved:\n${outsider.stdout}`)
    assert.match(outsider.stdout, /is NOT in app\.service's control group/,
      'and the refusal must say which property failed')

    // (b) IN THE CONTROL GROUP, BUT WITH NO STATE_DIRECTORY. This is the case that decides the
    //     lock path: without it the application joins `process.cwd()/locks/…`, a different inode.
    const stateless = await runListenerProof({
      ...base, FAKE_MAIN_PID: String(noState.pid), FAKE_CGROUP: ownCgroup, FAKE_LISTENER_PID: String(noState.pid),
    })
    assert.match(stateless.stdout, /^UNPROVEN=/m, stateless.stdout)
    assert.match(stateless.stdout, /NO STATE_DIRECTORY in its environment/,
      'and it must name the reason the lock would be a different file')

    // (c) A STATE_DIRECTORY THAT IS NOT THIS ONE.
    const elsewhere = await runListenerProof({
      ...base, FAKE_MAIN_PID: String(wrongState.pid), FAKE_CGROUP: ownCgroup, FAKE_LISTENER_PID: String(wrongState.pid),
    })
    assert.match(elsewhere.stdout, /^UNPROVEN=/m, elsewhere.stdout)
    assert.match(elsewhere.stdout, /STATE_DIRECTORY='\/var\/lib\/somewhere-else'/, elsewhere.stdout)

    // (d) THE UNIT IS NOT ACTIVE, whatever is on the port.
    const inactive = await runListenerProof({
      ...base, FAKE_IS_ACTIVE: '3', FAKE_MAIN_PID: String(insider.pid), FAKE_CGROUP: ownCgroup,
      FAKE_LISTENER_PID: String(insider.pid),
    })
    assert.match(inactive.stdout, /does not report app\.service active/, inactive.stdout)

    // (e) ONE ATTRIBUTED ROW BESIDE ONE `ss` COULD NOT ATTRIBUTE. Taking the pids that were named
    //     and ignoring the rest answers a different question from "which process did the fetch
    //     reach" — with SO_REUSEPORT the kernel may hand the connection to the socket this run
    //     cannot name. update.sh's prove_service_owns_port already refuses on exactly this.
    const mixed = await runListenerProof({
      ...base, FAKE_MAIN_PID: String(insider.pid), FAKE_CGROUP: ownCgroup,
      FAKE_LISTENER_PID: String(insider.pid), FAKE_UNATTRIBUTED_ROW: '1',
    })
    assert.match(mixed.stdout, /^UNPROVEN=/m,
      `one attributed listener beside one unattributable one is not a proof:\n${mixed.stdout}`)
    assert.match(mixed.stdout, /shows 2 listening socket\(s\) on :3000 and attributes 1 of them to no pid at all/,
      'and it must count the ROWS, not the pids it happened to read')

    // (f) NOTHING HOLDS THE PORT — `systemctl start` returned but nothing bound.
    const nobody = await runListenerProof({
      ...base, FAKE_MAIN_PID: String(insider.pid), FAKE_CGROUP: ownCgroup, FAKE_LISTENER_PID: '',
    })
    assert.match(nobody.stdout, /reports no listening socket on :3000 at all/,
      `nothing listening is its own answer, distinct from a row nobody owns:\n${nobody.stdout}`)

    // (g) CONTROL. The unit's own process, in its control group, with this run's state directory
    //     first in a colon-separated $STATE_DIRECTORY — which is what systemd hands a unit with
    //     several StateDirectory= entries, and what lib/crontab-reconcile-lock.ts takes the first
    //     of. Without this the five refusals above could be a proof that refuses everything.
    const proven = await runListenerProof({
      ...base, FAKE_MAIN_PID: String(insider.pid), FAKE_CGROUP: ownCgroup, FAKE_LISTENER_PID: String(insider.pid),
    })
    assert.match(proven.stdout, new RegExp(`^PROVEN=${insider.pid}$`, 'm'),
      `the unit's own listener must be proved:\n${proven.stdout}${proven.stderr}`)
  } finally {
    for (const child of [impostor, insider, wrongState, noState]) child.kill('SIGKILL')
  }
})

test('[crontab-lock-fence] an UNREADABLE /proc/<pid>/environ is proof not established, not proof', async () => {
  // The clause that closes the loop is a read of another process's environment, so what happens
  // when it cannot be read has to be an answer rather than an omission. Constructed for real: pid 1
  // is root's, its /proc/<pid>/cgroup is world-readable and its /proc/<pid>/environ is not — so the
  // control-group half passes and the STATE_DIRECTORY half cannot be asked.
  assert.notEqual(process.getuid?.(), 0,
    'this case models a process this run cannot read the environment of, which does not apply to '
    + 'root — run the unit tests as an unprivileged user')

  const result = await runListenerProof({
    FAKE_PORT: '3000', FAKE_MAIN_PID: '1', FAKE_CGROUP: cgroupOf(1), FAKE_LISTENER_PID: '1',
  })
  assert.match(result.stdout, /^UNPROVEN=/m,
    `an environment that cannot be read must not be treated as a pass:\n${result.stdout}`)
  assert.match(result.stdout, /\/proc\/1\/environ could not be read/, result.stdout)
  assert.match(result.stdout, /hidepid/, 'and it must say what the two realistic causes are')
})

// ---------------------------------------------------------------------------
// 17 — the one documented path through with_crontab_lock that does not hold the lock
//
// `--dry-run` is the exemption, and it is in the library rather than at any call site. Two claims
// are made for it and both are run here: a dry run needs neither root nor a prepared lock file, and
// no crontab WRITE is reachable under it. The control is the same program with the bypass down —
// which refuses, naming the missing lock, and is what makes the first half a bypass and not a
// program that would have worked anyway.
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] --dry-run needs no lock file and writes no crontab', async () => {
  const dryDir = join(HARNESS, 'dry-run')
  const dryBin = join(dryDir, 'bin')
  const dryLog = join(dryDir, 'calls.log')
  mkdirSync(dryBin, { recursive: true })
  rmSync(dryLog, { force: true })
  writeFileSync(join(dryBin, 'crontab'), `#!/bin/sh
echo "crontab $*" >> '${dryLog}'
for a in "$@"; do last="$a"; done
if [ "$last" = "-l" ]; then echo '*/5 * * * * /usr/bin/true'; fi
exit 0
`)
  chmodSync(join(dryBin, 'crontab'), 0o755)

  // NO crontab_lock_paths call and NO lock file anywhere: that is the point.
  const program = [
    'set -uo pipefail',
    `PATH='${dryBin}':"$PATH"`,
    `source '${CRONTAB_LOCK_LIB}'`,
    'DRY_RUN=true',
    'CRONTAB_LOCK_DRY_RUN=true',
    'APP_USER=appuser',
    `CRON_BACKUP='${join(dryDir, 'no-such-backup')}'`,
    'CRON_FENCED=false',
    'CRON_BACKUP_CREATED=false',
    "YELLOW=''; RESET=''",
    'info(){ :; }; ok(){ :; }; warn(){ :; }',
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    shellFunctionFrom(DEPLOY_SH, 'fence_cron_locked', 'scripts/deploy.sh'),
    shellFunctionFrom(DEPLOY_SH, 'fence_cron', 'scripts/deploy.sh'),
    shellFunctionFrom(DEPLOY_SH, 'unfence_cron_locked', 'scripts/deploy.sh'),
    shellFunctionFrom(DEPLOY_SH, 'unfence_cron', 'scripts/deploy.sh'),
    'fence_cron',
    'unfence_cron',
    'echo "CRON_FENCED=${CRON_FENCED}"',
  ].join('\n')

  const dry = await sh(program)
  assert.equal(dry.code, 0, `a dry run must complete with no lock file at all:\n${dry.stderr}`)
  assert.match(dry.stdout, /CRON_FENCED=true/, 'and it must still report what it would have fenced')

  const calls = existsSync(dryLog) ? readFileSync(dryLog, 'utf8') : ''
  assert.match(calls, /^crontab -u appuser -l$/m,
    'precondition: the dry run really did READ the crontab, so this is not a program that ran nothing')
  assert.deepEqual(
    calls.split('\n').filter(Boolean).filter((line) => !/^crontab -u appuser -l$/.test(line)),
    [],
    'a dry run must never write the crontab — every recorded invocation must be the read',
  )

  // CONTROL. The same program with the bypass down refuses, and names what is missing. Without
  // this the run above could be a program that never needed the lock in the first place.
  const strict = await sh(program.replace('CRONTAB_LOCK_DRY_RUN=true', 'CRONTAB_LOCK_DRY_RUN=false'))
  assert.equal(strict.code, 9, `with the bypass down the same program must refuse:\n${strict.stdout}`)
  assert.match(strict.stderr, /before prepare_crontab_lock pinned the crontab reconciliation lock/,
    'and say that the entrypoint never prepared one, which is an ordering bug and not an operator '
    + 'error: since the relocation the acquisition is taken on the descriptor the preparation pinned, so '
    + '"no descriptor" is the only state that can mean "no preparation happened"')
})

// ---------------------------------------------------------------------------
// 20 — LOAD-BEARING: a schedule saved between the service becoming REACHABLE and the
//      unfence completing SURVIVES the unfence
//
// Codex r27's first HIGH, and the reason it is NOT a repeat of section 15. There the lock was
// missing and two writers interleaved; here the lock is present and working. The new service
// accepted traffic sections ago, the operator saves a schedule, the application takes the SAME
// flock, writes the block it projected from the committed settings rows, releases and reports
// success — every one of those steps correct. The cutover then takes the lock in ITS turn and
// installs the snapshot it took before the stop. Perfectly ordered. The row says enabled, nothing
// is scheduled, and no error was raised anywhere.
//
// Exclusion establishes ORDER; it does not establish which content is TRUE. So the property under
// test is not "the two did not overlap" — they did not, and it did not help — but "the write that
// survives is the one the database backs".
//
// Route: backup-schedule.tsx -> saveBackupScheduleSettings -> reconcileCrontab, racing the shipped
// unfence_cron out of scripts/install.sh. Both writers drive REAL `crontab` executables over one
// real file, and the save is a real commit into the settings store.
// ---------------------------------------------------------------------------

/**
 * The shipped unfence with its plan replaced by "install the snapshot" — the body as it stood
 * before this round, expressed as a one-line edit to the shipped source so that a change to that
 * line breaks the mutation rather than letting it drift into testing nothing.
 */
const blindRestoreMutation = (src: string): string => {
  // THE WHOLE PLAN, INCLUDING ITS THREE-WAY DISPATCH. This used to
  // be a single line; the planner now answers "could not compute" separately from "the world
  // moved", so the mutation lifts all three lines. Anchored on the exact shipped text, so a change
  // to the dispatch breaks this mutation rather than letting it drift into testing nothing.
  const before = '  plan_crontab_unfence "${backup}" "${current}" || plan_rc=$?\n'
    + '  [[ "${plan_rc}" -ne "${CRONTAB_COMPUTE_FAILED}" ]] || return "${CRONTAB_COMPUTE_FAILED}"\n'
    + '  [[ "${plan_rc}" -eq 0 ]] || return "${CRONTAB_UNFENCE_DIVERGED}"'
  assert.ok(src.includes(before), `scripts/install.sh must plan the unfence here:\n${before}`)
  return src.replace(before, '  CRON_UNFENCE_PLAN=snapshot; CRON_UNFENCE_TEXT="${backup}"')
}

async function saveInsideTheUnfenceWindow(mutate?: (src: string) => string) {
  writeFileSync(CRONTAB_FILE, CUTOVER_ORIGINAL)
  rmSync(CUTOVER_BACKUP, { force: true })

  // The cutover fences, post-stop, exactly as it ships. Nothing is parked: this window is not a
  // race inside one read-modify-write, it is the ordinary gap between two of them.
  const fenced = await sh(cutoverProgram('fence_cron'))
  assert.equal(fenced.code, 0, `the shipped fence must complete:\n${fenced.stderr}`)

  // THE WINDOW. Migration done, new build serving, unfence not yet reached. The lock is free, so
  // the application is NOT refused — it commits and writes, as it would on any ordinary day.
  const saved = await saveBackup(true)
  const installedInWindow = backupLineInstalled()

  const restore = await sh(cutoverProgram(
    'CRON_FENCED=true\nunfence_cron\necho "PLAN=${CRON_UNFENCE_PLAN}"', { mutate }))
  return { saved, installedInWindow, restore, final: crontabText() }
}

test('[crontab-lock-fence] a schedule saved after the service is reachable SURVIVES the unfence', async () => {
  const run = await saveInsideTheUnfenceWindow()

  // Not vacuous: the save really did commit and its block really did reach the crontab while the
  // fence was up. If either of these stopped being true the assertion below would pass for the
  // wrong reason.
  assert.deepEqual(run.saved, { status: 'saved' },
    'the lock is free in this window, so the save must succeed — that is the premise of the defect')
  assert.equal(run.installedInWindow, true,
    'and its managed block must actually be in the crontab before the unfence runs')

  assert.equal(run.restore.code, 0, `the unfence must complete:\n${run.restore.stderr}`)
  assert.match(run.restore.stdout, /PLAN=merge/,
    'the live crontab is not the fence projection of the backup, so the snapshot route must not be taken')

  // THE PROPERTY. The schedule the operator was told was saved is still scheduled.
  assert.equal(backupLineInstalled(), true,
    'THE COMMITTED SAVE SURVIVES: a snapshot taken before the cutover must not overwrite it')

  // …and the merge is not "keep the new, lose the old": the operator's own line is back, and back
  // ACTIVE. The crontab holds no other record of it, so losing it would be the same defect facing
  // the other way.
  assert.match(run.final, /^\*\/5 \* \* \* \* \/usr\/bin\/true$/m,
    'the operator line must be un-fenced, not left commented out')
  assert.match(run.final, /^# an operator line the cutover must put back$/m)
  assert.doesNotMatch(run.final, /#DEPLOY-FENCE#/,
    'no fence mark may survive the unfence')
})

test('[crontab-lock-fence] MUTATION: a blind restore of the snapshot discards that save silently', async () => {
  // THE ROUTE, RUN. One line of the shipped body reverted to "install the backup", which is what
  // it did before this round and what deploy.sh and update.sh did at the same site. If this test
  // ever reports the same outcome as the one above, the plan has stopped deciding anything.
  const run = await saveInsideTheUnfenceWindow(blindRestoreMutation)

  assert.deepEqual(run.saved, { status: 'saved' })
  assert.equal(run.installedInWindow, true)
  assert.equal(run.restore.code, 0, `the blind restore must complete:\n${run.restore.stderr}`)
  assert.match(run.restore.stdout, /PLAN=snapshot/)

  assert.equal(backupLineInstalled(), false,
    'THE LOST UPDATE: the save returned `saved`, and the schedule it committed is not in the crontab')
  assert.equal(run.final, CUTOVER_ORIGINAL,
    'the pre-cutover snapshot went back verbatim, over a later, correct write')
})

// ---------------------------------------------------------------------------
// 21 — LOAD-BEARING: a transition recovery whose crontab does not match the backup's
//      projection REFUSES rather than restoring
//
// Codex r27's second HIGH: the same defect reached through the first-rollout recovery path. There
// the predecessor is STILL SERVING and was built before this lock existed, so no exclusion of ours
// ever reached it; the interrupted run's backup can be minutes or hours stale, and every schedule
// saved since went into the live crontab and into no backup at all. No concurrent write is
// required for this one — only elapsed time.
//
// A backup is safe to install blindly only if the world still matches what it was taken from, so
// the recovery asks exactly that: is the live crontab the fence's own projection of this backup?
// Equal, and the snapshot is provably current. Different, and this path REFUSES — it does not
// merge, because unlike the unfence window the writer here need not have held the lock, need not
// be the application, and the divergence is not bounded. Nothing has been stopped and nothing
// migrated at this point, so refusing costs a re-run.
//
// Route: scripts/install.sh -> resume_from_interrupted_arming -> resume_restore_cron_locked.
// ---------------------------------------------------------------------------

/** The fence transform, asked of the SHIPPED library rather than restated here. */
async function fenceProjectionOf(text: string): Promise<string> {
  const quoted = `'${text.replace(/'/g, "'\\''")}'`
  const { code, stdout, stderr } = await sh(
    `set -uo pipefail\ndie(){ exit 1; }\nsource '${CRONTAB_LOCK_LIB}'\ncrontab_fence_projection ${quoted}`)
  assert.equal(code, 0, stderr)
  return stdout
}

/** What a reconciliation by the still-serving predecessor left behind, after the backup was taken. */
const PREDECESSOR_BLOCK = '# --- OTI CRON START ---\n'
  + '*/7 * * * * curl -H "Authorization: Bearer $CRON_SECRET" "$BASE_URL/backup"\n'
  + '# --- OTI CRON END ---'

const blindResumeMutation = (src: string): string => {
  // The comparison has three answers since Codex r31, so "skip it entirely" is expressed by
  // asserting the unmoved answer rather than by falsifying one `if`. Both branches below it then
  // fall through, which is exactly what the pre-comparison resume did.
  const before = '  crontab_is_unmoved_since_backup "${backup}" "${current}" || unmoved=$?'
  assert.ok(src.includes(before),
    `scripts/install.sh must compare the live crontab with the backup projection here:\n${before}`)
  return src.replace(before, '  unmoved=0')
}

async function resumeAgainst(live: string, mutate?: (src: string) => string) {
  writeFileSync(CUTOVER_BACKUP, `${CUTOVER_ORIGINAL.replace(/\n$/, '')}\n`)
  writeFileSync(CRONTAB_FILE, live)
  // The SHIPPED call shape: a failure here is fatal to the run, which is what makes "refuses"
  // different from "skips". `die` is the harness's, and it exits 9.
  const run = await sh(cutoverProgram(
    'CRON_FENCED=true\n'
    + 'with_crontab_lock resume_restore_cron_locked || die "the crontab could not be restored.'
    + '${RESUME_CRON_DIVERGED:+ THE REASON IS NOT THE LOCK: }${RESUME_CRON_DIVERGED}"\n'
    + 'echo RESTORED',
    { extraFunctions: ['resume_restore_cron_locked'], mutate }))
  return { run, final: crontabText() }
}

test('[crontab-lock-fence] a transition recovery REFUSES a backup whose world has moved', async () => {
  const projection = await fenceProjectionOf(CUTOVER_ORIGINAL.replace(/\n$/, ''))

  // CONTROL FIRST, so the refusal below is a decision and not a function that refuses everything.
  // Nothing wrote since the interrupted run fenced: the live crontab IS the projection, and the
  // backup goes back.
  const untouched = await resumeAgainst(projection)
  assert.equal(untouched.run.code, 0, untouched.run.stderr)
  assert.match(untouched.run.stdout, /RESTORED/)
  assert.equal(untouched.final, CUTOVER_ORIGINAL,
    'an unmoved world restores exactly what the interrupted run had')
  assert.equal(existsSync(CUTOVER_BACKUP), false, 'and the backup it consumed is gone')

  // THE FINDING. The predecessor — still serving, never party to this lock — reconciled after the
  // backup was taken. The live crontab is no longer the projection of it.
  const moved = await resumeAgainst(`${projection}${PREDECESSOR_BLOCK}\n`)
  assert.equal(moved.run.code, 9,
    'a recovery that cannot prove the snapshot is current must FAIL, so its caller dies')
  assert.doesNotMatch(moved.run.stdout, /RESTORED/)
  assert.match(moved.run.stderr, /THE REASON IS NOT THE LOCK: the live crontab is not the fence's own projection/,
    'and the operator is told it was the crontab that moved, not a lock that was busy')
  assert.equal(moved.final, `${projection}${PREDECESSOR_BLOCK}\n`,
    'and it must leave the crontab EXACTLY as it found it — refusing means writing nothing')
  assert.equal(existsSync(CUTOVER_BACKUP), true,
    'the backup stays on disk: the operator is told to settle it, so it must still be there')

  // …and the SHIPPED caller, in all three entrypoints, distinguishes this refusal from a lock it
  // could not take — the two have different remedies and the message must not merge them.
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    assert.match(src, /with_crontab_lock resume_restore_cron_locked \|\| die/,
      `${name} must die when the interrupted arming's crontab cannot be put back`)
    assert.match(src, /\$\{RESUME_CRON_DIVERGED:\+ THE REASON IS NOT THE LOCK: \}\$\{RESUME_CRON_DIVERGED\}/,
      `${name} must say WHICH refusal this is`)
  }
})

test('[crontab-lock-fence] MUTATION: without that comparison the recovery restores over the later write', async () => {
  // THE ROUTE, RUN. The comparison short-circuited to false — the shipped body before this round,
  // which installed the backup wholesale whatever the crontab had become.
  const projection = await fenceProjectionOf(CUTOVER_ORIGINAL.replace(/\n$/, ''))
  const moved = await resumeAgainst(`${projection}${PREDECESSOR_BLOCK}\n`, blindResumeMutation)

  assert.equal(moved.run.code, 0, moved.run.stderr)
  assert.match(moved.run.stdout, /RESTORED/)
  assert.equal(moved.final, CUTOVER_ORIGINAL,
    'THE SILENT LOSS: the predecessor block committed after the backup was taken is simply gone')
  assert.doesNotMatch(moved.final, /OTI CRON START/)
})

// ---------------------------------------------------------------------------
// 22 — LOAD-BEARING: a missing or failing socket tool REFUSES rather than fencing
//
// Codex r27's third HIGH, and it is about code this branch added last round. The cutover fence
// moved below the stop because the only exclusion that reaches a predecessor built before the
// shared lock is that it is NOT RUNNING — so "nothing is serving" stopped being a remark and
// became the premise the fence rests on. The proof of that premise then warned when `ss` was
// missing and fenced anyway, and its `ss … | grep -q` pipeline could not tell an `ss` that
// found nothing from an `ss` that failed: both yield no output, the grep fails to match, and an
// unanswerable question is recorded as the answer "nobody is there".
//
// Absence of evidence read as evidence of absence — the shape this branch has closed at the
// responder attribution, the listener census and the marker sentinel.
//
// Route: scripts/update.sh's post-stop drain (and the identical sites in install.sh and
// deploy.sh), through the shared require_port_drained.
// ---------------------------------------------------------------------------

const DRAIN_BIN = join(HARNESS, 'drain-bin')
const DRAIN_EMPTY_PATH = join(HARNESS, 'drain-nothing')
mkdirSync(DRAIN_BIN, { recursive: true })
mkdirSync(DRAIN_EMPTY_PATH, { recursive: true })

/** A doubled `ss`, because a real one cannot be made to fail on demand. */
function writeSs(body: string) {
  writeFileSync(join(DRAIN_BIN, 'ss'), `#!/bin/sh\n${body}\n`)
  chmodSync(join(DRAIN_BIN, 'ss'), 0o755)
}
const SS_HEADER = 'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port'

function drainProgram(port: string, opts: { path?: string; legacy?: boolean } = {}): string {
  const probe = opts.legacy
    // The pipeline the shipped proof REPLACES, kept here as the mutation route rather than as a
    // description of one. Both halves of the old shape are present: the `command -v` fall-through
    // and the single grep that reads a failed query as an empty socket listing.
    ? `if command -v ss >/dev/null 2>&1; then
  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":${port}\\$"; then echo "REFUSED=bound"; else echo DRAINED; fi
else
  echo DRAINED
fi`
    : `if require_port_drained '${port}'; then echo DRAINED; else echo "REFUSED=\${PORT_DRAIN_REASON}"; fi`
  return [
    'set -uo pipefail',
    `PATH='${opts.path ?? `${DRAIN_BIN}:${process.env.PATH}`}'`,
    'IMS_PORT_DRAIN_WAIT_SECONDS=0',
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    `source '${CRONTAB_LOCK_LIB}'`,
    probe,
  ].join('\n')
}

test('[crontab-lock-fence] a drain that could not be PROVED refuses, in every way of not knowing', async () => {
  // CONTROL FIRST. A census that ran and found the port free must say so, or every refusal below
  // is a function that refuses everything.
  writeSs(`echo '${SS_HEADER}'\nprintf 'LISTEN 0 511 0.0.0.0:5544 0.0.0.0:*\\n'`)
  const free = await sh(drainProgram('3000'))
  assert.match(free.stdout, /^DRAINED$/m,
    'a census that ran and saw nothing on the port is the one case that may proceed')

  // …and it is looking at the port it was given.
  const bound = await sh(drainProgram('5544'))
  assert.match(bound.stdout, /REFUSED=1 socket\(s\) are still listening on :5544/)

  // (a) NO `ss` AT ALL. The premise cannot be established on this host, so the run stops.
  const missing = await sh(drainProgram('3000', { path: DRAIN_EMPTY_PATH }))
  assert.match(missing.stdout, /REFUSED=`ss` is not installed/,
    'a missing tool is not a proof of absence')

  // (b) `ss` PRESENT AND FAILING. The old pipeline could not see this at all.
  writeSs('exit 2')
  const failed = await sh(drainProgram('3000'))
  assert.match(failed.stdout, /REFUSED=`ss -ltn` exited 2, so the socket census FAILED/)

  // (c) `ss` EXITING 0 WITH NOTHING. It always prints its header; silence means it did not do what
  // it was asked, whatever it exited with.
  writeSs('exit 0')
  const silent = await sh(drainProgram('3000'))
  assert.match(silent.stdout, /REFUSED=`ss -ltn` exited 0 but produced no output at all/)

  // (d) NO PORT RESOLVED. Nothing to census, so nothing is proved.
  writeSs(`echo '${SS_HEADER}'`)
  const unresolved = await sh(drainProgram(''))
  assert.match(unresolved.stdout, /REFUSED=the application port could not be resolved/)
})

test('[crontab-lock-fence] MUTATION: the pipeline this replaced calls all three of those DRAINED', async () => {
  // THE ROUTE, RUN. Same three conditions, same doubled `ss`, through the shape the shipped proof
  // replaced. Each one reports the port drained — which is what then fenced the crontab and
  // migrated.
  const missing = await sh(drainProgram('3000', { path: DRAIN_EMPTY_PATH, legacy: true }))
  assert.match(missing.stdout, /^DRAINED$/m, 'the old shape fell straight through a missing `ss`')

  writeSs('exit 2')
  const failed = await sh(drainProgram('3000', { legacy: true }))
  assert.match(failed.stdout, /^DRAINED$/m, 'and read a failed query as an empty socket listing')

  writeSs('exit 0')
  const silent = await sh(drainProgram('3000', { legacy: true }))
  assert.match(silent.stdout, /^DRAINED$/m, 'and read silence the same way')

  // CONTROL — the old shape did detect a listener it could actually see, so the three above are
  // its blind spots and not a probe that never refuses.
  writeSs(`echo '${SS_HEADER}'\nprintf 'LISTEN 0 511 0.0.0.0:5544 0.0.0.0:*\\n'`)
  const bound = await sh(drainProgram('5544', { legacy: true }))
  assert.match(bound.stdout, /REFUSED=bound/)
})

// ---------------------------------------------------------------------------
// 23 — the sweep: ALL THREE entrypoints prove the drain, fatally, before they fence
// ---------------------------------------------------------------------------

/**
 * The rule, as a function so the mutation control below can run the SAME logic over a mutated
 * source. Reports what is wrong with one entrypoint's drain proof, or an empty list.
 */
function drainProofFaultsIn(name: string, src: string): string[] {
  const faults: string[] = []
  const lines = src.split('\n')

  const calls = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /^\s*require_port_drained\b/.test(line))
  if (calls.length !== 1) {
    faults.push(`${name}: expected exactly one require_port_drained call, found ${calls.length}`)
    return faults
  }
  // FATAL, not advisory. `|| die` on the same line, which is how every other refusal in these
  // scripts is spelled.
  if (!/\|\|\s*die\b/.test(calls[0].line) && !/\|\|\s*die\s*\\$/.test(calls[0].line)) {
    faults.push(`${name}: the drain proof does not die on failure: ${calls[0].line.trim()}`)
  }
  // BEFORE the fence, because the fence is what rests on it. The MAIN-FLOW fence: the other
  // `fence_cron` in each of these files is the nested re-fence inside adopt_cron_fence_locked,
  // which runs on an already-adopted fence long before this section and is not what the drain is
  // the premise for. Classified by enclosing function rather than by position, so moving either
  // one shows up here.
  const fences = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /^\s*fence_cron$/.test(line))
    .filter(({ index }) => enclosingFunctionInSource(lines, index + 1) === '(top level)')
  if (fences.length !== 1) {
    faults.push(`${name}: expected exactly one main-flow fence_cron, found ${fences.length}`)
  } else if (fences[0].index < calls[0].index) {
    faults.push(`${name}: fence_cron runs before the drain is proved`)
  }

  // AND NO SURVIVING FAIL-OPEN PIPELINE. A drain expressed as `ss … | grep -q` cannot tell a query
  // that failed from a port that is free, wherever it is put.
  lines.forEach((line, index) => {
    if (line.trimStart().startsWith('#')) return
    if (/\bss\s+-ltn\b/.test(line) && /grep\s+-q/.test(line)) {
      faults.push(`${name}:${index + 1}: a fail-open \`ss -ltn | grep -q\` drain remains`)
    }
  })
  return faults
}

test('[crontab-lock-fence] install, deploy and update all PROVE the drain before fencing', () => {
  const faults = SHELL_ENTRYPOINTS.flatMap(([name, src]) => drainProofFaultsIn(name, src))
  assert.deepEqual(faults, [],
    'every entrypoint must prove the drain fatally, before its fence: ' + JSON.stringify(faults))

  // NOT VACUOUS: the walk really did find a call and a fence in each of the three.
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    assert.match(src, /^\s*require_port_drained /m, `${name} must call the shared drain proof`)
    const mainFlowFences = src.split('\n')
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => /^\s*fence_cron$/.test(line))
      .filter(({ index }) => enclosingFunctionInSource(src.split('\n'), index + 1) === '(top level)')
    assert.equal(mainFlowFences.length, 1, `${name} must still fence in its main flow`)
  }
  // And the proof lives in ONE place, so a fourth entrypoint cannot get it subtly wrong.
  assert.match(CRONTAB_LOCK_LIB_SRC, /^require_port_drained\(\) \{$/m)
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    assert.doesNotMatch(src, /^require_port_drained\(\) \{$/m,
      `${name} must use the shared proof, not restate it`)
  }
})

test('[crontab-lock-fence] MUTATION: the sweep rejects each way of putting the fail-open back', () => {
  const base = UPDATE_SH
  const call = base.split('\n').find((l) => /^\s*require_port_drained\b/.test(l))
  assert.ok(call, 'scripts/update.sh must call require_port_drained')

  const placements: Array<[string, string]> = [
    ['a drain proof that only warns',
      base.replace(call!, call!.replace(/\|\| die \\?$/, '|| warn "could not check" \\'))],
    ['the fence moved above the proof',
      base.replace(call!, 'fence_cron\n' + call!)],
    ['an ss|grep -q pipeline put back somewhere else',
      base + '\nif ss -ltn 2>/dev/null | awk \'{print $4}\' | grep -q ":${APP_PORT}\\$"; then :; fi\n'],
    ['the call removed altogether', base.replace(call!, '  true \\')],
  ]
  for (const [what, mutated] of placements) {
    assert.notEqual(mutated, base, `the ${what} mutation must change the source`)
    assert.notDeepEqual(drainProofFaultsIn('scripts/update.sh', mutated), [],
      `the sweep must reject ${what}`)
  }

  // CONTROL — the unmutated source comes back clean through the very same function.
  assert.deepEqual(drainProofFaultsIn('scripts/update.sh', base), [])
})

// ---------------------------------------------------------------------------
// 23 — LOAD-BEARING: a crontab that could not be READ is not a crontab with nothing in it
//
// Codex r28's two HIGHs, and they are round 27's third HIGH reached through a different command.
// There the socket census read a missing `ss`, a non-zero `ss` and a silent `ss` as "nobody is
// listening". Here every `crontab -l` in all three entrypoints was written
//
//     current="$(crontab -u "$APP_USER" -l 2>/dev/null || true)"
//
// which throws away the diagnostic and converts every failure into the empty string. Two callers
// then read that empty string as a fact:
//
//   fence_cron_locked      "No crontab; nothing to fence" — and the cutover proceeds into the
//                          database fence and the migration with cron still armed.
//   unfence_cron_locked    an empty live crontab holds nothing the backup does not — so the
//                          pre-cutover snapshot goes back over a committed save.
//
// The fix is ONE reader, read_crontab_for(), and the interesting half of it is that exit status
// CANNOT do the separation: on the Vixie cron every supported platform ships, "no crontab for this
// user", "no such user" and "must be privileged" are all exit 1 with empty output. What separates
// them is the diagnostic, and only the benign one says `no crontab for <user>` and says nothing
// else. The shim below reproduces each of those states verbatim.
//
// WHAT THESE PIN, and the route each takes:
//   1. every failing read is UNRESOLVED, and a genuinely absent crontab is still RESOLVED
//                                          (scripts/lib/crontab-lock.sh -> read_crontab_for)
//   2. the fence ABORTS, before the database fence and the migration, in all three entrypoints
//                                          (fence_cron -> fence_cron_locked)
//   3. the unfence REFUSES rather than installing the snapshot
//                                          (unfence_cron -> unfence_cron_locked)
//   4. a deletion made while the fence was up is a WRITE, and is not undone
//                                          (plan_crontab_unfence)
//   5. a backup line appearing twice is not satisfied by one live occurrence, and moving an
//      environment assignment past a job is not "every line still exists"
//                                          (crontab_unmanaged_lines_missing_from)
// ---------------------------------------------------------------------------

const FAULT_DIR = join(HARNESS, 'crontab-faults')
const FAULT_BIN = join(FAULT_DIR, 'bin')
const FAULT_CRONTAB = join(FAULT_DIR, 'crontab.txt')
const FAULT_BACKUP = join(FAULT_DIR, 'crontab-appuser.bak')
mkdirSync(FAULT_BIN, { recursive: true })

/**
 * A `crontab` whose `-l` can be put into each state a real one reaches, selected by
 * $FAKE_CRONTAB_READ. The exit statuses and the diagnostics are not invented: they were taken off
 * `/usr/bin/crontab` from the Debian `cron` package (Vixie cron, setgid crontab) by running it in
 * each state — an existing user with no crontab, a user that does not exist, and `-u` as an
 * unprivileged caller. All three are exit 1 with empty stdout, which is exactly why `|| true` on
 * the exit status alone could never have told them apart.
 */
writeFileSync(join(FAULT_BIN, 'crontab'), `#!/bin/sh
user=self
if [ "$1" = "-u" ]; then user="$2"; shift 2; fi
if [ "$1" = "-l" ]; then
  case "\${FAKE_CRONTAB_READ:-ok}" in
    ok)       if [ -f '${FAULT_CRONTAB}' ]; then cat '${FAULT_CRONTAB}'; fi; exit 0 ;;
    absent)   echo "no crontab for $user" >&2; exit 1 ;;
    denied)   echo "must be privileged to use -u" >&2; exit 1 ;;
    nouser)   echo "crontab:  user '$user' unknown" >&2; exit 1 ;;
    silent)   exit 1 ;;
    partial)  if [ -f '${FAULT_CRONTAB}' ]; then cat '${FAULT_CRONTAB}'; fi
              echo "no crontab for $user" >&2; exit 1 ;;
    *)        echo "unmodelled mode" >&2; exit 1 ;;
  esac
fi
src="$1"
# A REJECTED WRITE, in the shape a real client rejects one: the
# input is CONSUMED, the diagnostic goes to stderr, NOTHING is installed, and the status is
# non-zero. Taken off Debian's Vixie crontab client by feeding it a malformed schedule.
case "\${FAKE_CRONTAB_WRITE:-ok}" in
  reject)
    if [ "$src" = "-" ]; then cat > /dev/null; fi
    echo "crontab: installing new crontab" >&2
    echo "/tmp/crontab.7Yh2Kf:2: bad minute" >&2
    echo "errors in crontab file, can't install." >&2
    exit 1 ;;
esac
if [ "$src" = "-" ]; then cat > '${FAULT_CRONTAB}'; else cat "$src" > '${FAULT_CRONTAB}'; fi
`)
chmodSync(join(FAULT_BIN, 'crontab'), 0o755)

function faultCrontabText(): string {
  return existsSync(FAULT_CRONTAB) ? readFileSync(FAULT_CRONTAB, 'utf8') : ''
}

/** A copy of the SHIPPED library with named edits applied, so a mutation runs real code. */
let mutatedLibSeq = 0
function libraryWith(edits: Array<[string, string]>): string {
  let src = CRONTAB_LOCK_LIB_SRC
  for (const [from, to] of edits) {
    assert.equal(src.split(from).length - 1, 1,
      `scripts/lib/crontab-lock.sh must contain exactly one:\n${from}`)
    src = src.replace(from, to)
  }
  assert.notEqual(src, CRONTAB_LOCK_LIB_SRC, 'a library mutation that changes nothing tests nothing')
  const path = join(FAULT_DIR, `crontab-lock-mutated-${++mutatedLibSeq}.sh`)
  writeFileSync(path, src)
  return path
}

/**
 * A bash program built out of one SHIPPED entrypoint's own functions, running against the fault
 * shim. `lib` swaps in a mutated library; `mutate` edits the assembled prelude, which is how the
 * pre-fix body is RUN rather than described.
 */
function faultProgram(
  where: string,
  src: string,
  body: string,
  opts: { functions: string[]; mutate?: (s: string) => string; lib?: string } = { functions: [] },
): string {
  const program = [
    'set -uo pipefail',
    `PATH='${FAULT_BIN}':"$PATH"`,
    'IMS_CRONTAB_LOCK_WAIT_SECONDS=30',
    `source '${opts.lib ?? CRONTAB_LOCK_LIB}'`,
    'APP_USER=appuser',
    `DATA_DIR='${FAULT_DIR}'`,
    `CRON_BACKUP='${FAULT_BACKUP}'`,
    // The backup is beside the marker, in the directory ensure_fence_marker_dir() makes private.
    'FENCE_FILE="$(dirname "${CRON_BACKUP}")/DEPLOY-FENCED"',
    'CRON_FENCED=false',
    'CRON_BACKUP_CREATED=false',
    'DRY_RUN=false',
    "YELLOW=''; RESET=''",
    'info(){ :; }; ok(){ :; }; success(){ :; }; warn(){ echo "WARN: $*" >&2; }',
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    ...(opts.functions.includes('publish_cron_backup') && !opts.functions.includes('ensure_fence_marker_dir')
      ? ['ensure_fence_marker_dir'] : []).map((name) => shellFunctionFrom(src, name, where)),
    ...opts.functions.map((name) => shellFunctionFrom(src, name, where)),
    // LAST, because the preparation calls `die` and the definition above is where it comes from.
    ...shellLockPreparationLines(),
  ].join('\n')
  const prelude = opts.mutate ? opts.mutate(program) : program
  if (opts.mutate) assert.notEqual(prelude, program, 'a mutation that changes nothing tests nothing')
  return `${prelude}\n${body}`
}

/** The three entrypoints, with the spelling each uses for the user, since the bodies are lifted verbatim. */
const FAULT_ENTRYPOINTS: Array<[string, string, string]> = [
  ['scripts/install.sh', INSTALL_SH, '"${APP_USER}"'],
  ['scripts/deploy.sh', DEPLOY_SH, '"$APP_USER"'],
  ['scripts/update.sh', UPDATE_SH, '"${APP_USER}"'],
]

const FAULT_ORIGINAL = '# an operator line the cutover must put back\n*/5 * * * * /usr/bin/true\n'

/**
 * THE PRE-FIX BODY OF THE READ, put back at whichever site the marker names. `read_crontab_for … ||
 * die \` becomes the suppressed read it replaced, with the continuation swallowed by `:` so the
 * long message below it stays a well-formed argument. Everything downstream then sees exactly what
 * it saw before this round: an empty string, and no way to know why.
 */
function failOpenReadMutation(user: string) {
  return (src: string): string => {
    const marker = `  read_crontab_for ${user} || die \\`
    assert.equal(src.split(marker).length - 1, 1, `the fence must read the crontab on one line:\n${marker}`)
    return src.replace(marker,
      `  current="$(crontab -u ${user} -l 2>/dev/null || true)"\n`
      + '  CRONTAB_READ_TEXT="$current"\n'
      + '  CRONTAB_READ_PRESENT=true\n'
      + '  : \\')
  }
}

test('[crontab-lock-fence] a crontab read that did not RESOLVE is refused, and a crontab that is genuinely ABSENT is not', async () => {
  const probe = async (mode: string, lib = CRONTAB_LOCK_LIB) => sh([
    'set -uo pipefail',
    `PATH='${FAULT_BIN}':"$PATH"`,
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    `source '${lib}'`,
    `export FAKE_CRONTAB_READ='${mode}'`,
    'if read_crontab_for appuser; then',
    '  echo "RESOLVED present=${CRONTAB_READ_PRESENT} text=[${CRONTAB_READ_TEXT}]"',
    'else',
    '  echo "UNRESOLVED ${CRONTAB_READ_REASON}"',
    'fi',
  ].join('\n'))

  writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)

  // CONTROL, FIRST. A crontab that reads normally resolves and carries its content, so the
  // refusals below are a decision and not a function that refuses everything.
  const ok = await probe('ok')
  assert.match(ok.stdout, /^RESOLVED present=true text=\[# an operator line/m,
    `a readable crontab must resolve, with its content:\n${ok.stdout}${ok.stderr}`)

  // LOAD-BEARING HALF ONE. A genuinely absent crontab is a real answer and must stay one: making
  // every non-zero exit a refusal would trade one failure for another, and every fresh box has no
  // crontab at all.
  const absent = await probe('absent')
  assert.match(absent.stdout, /^RESOLVED present=false text=\[\]$/m,
    `"no crontab for appuser" is an ANSWER, not a failure:\n${absent.stdout}${absent.stderr}`)

  // LOAD-BEARING HALF TWO. Every other way of exiting non-zero is unresolved — and each of these
  // exits 1 with empty output exactly as the benign case does, which is why the exit status alone
  // could never have done this.
  for (const [mode, expected] of [
    ['denied', /must be privileged to use -u/],
    ['nouser', /unknown/],
    ['silent', /nothing at all/],
  ] as Array<[string, RegExp]>) {
    const run = await probe(mode)
    assert.match(run.stdout, /^UNRESOLVED /m,
      `\`${mode}\` must not be read as an absent crontab:\n${run.stdout}${run.stderr}`)
    assert.match(run.stdout, expected, `and it must quote what crontab actually said:\n${run.stdout}`)
  }

  // …and the benign message is matched WHOLE. Output alongside it means something was read and
  // then something failed, which is not "there is no crontab".
  const partial = await probe('partial')
  assert.match(partial.stdout, /^UNRESOLVED /m,
    `output plus the absence message is not an absence:\n${partial.stdout}${partial.stderr}`)
})

test('[crontab-lock-fence] MUTATION: with the failure suppressed, every one of those refusals becomes "there is no crontab"', async () => {
  // THE ROUTE, RUN. The resolution rule replaced by "any non-zero exit means there is no crontab",
  // which is precisely what `2>/dev/null || true` amounted to at all thirteen call sites.
  const lib = libraryWith([[
    '  if [[ -z "${out}" ]] && crontab_read_says_no_crontab "${user}" "${err}"; then',
    '  if true; then',
  ]])
  const probe = async (mode: string) => sh([
    'set -uo pipefail',
    `PATH='${FAULT_BIN}':"$PATH"`,
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    `source '${lib}'`,
    `export FAKE_CRONTAB_READ='${mode}'`,
    'if read_crontab_for appuser; then echo "RESOLVED present=${CRONTAB_READ_PRESENT}"; else echo UNRESOLVED; fi',
  ].join('\n'))

  for (const mode of ['denied', 'nouser', 'silent']) {
    const run = await probe(mode)
    assert.match(run.stdout, /^RESOLVED present=false$/m,
      `without the diagnostic rule, \`${mode}\` reports an absent crontab:\n${run.stdout}${run.stderr}`)
  }

  // AND THE OTHER WAY, because a fix that trades one failure for another is not a fix. With the
  // absence rule removed entirely — "any non-zero exit is a failure" — a fresh box, which has no
  // crontab at all and says so, becomes an unresolved read and every fence stops on it.
  const refuseEverything = libraryWith([[
    '  if [[ -z "${out}" ]] && crontab_read_says_no_crontab "${user}" "${err}"; then',
    '  if false; then',
  ]])
  const absent = await sh([
    'set -uo pipefail',
    `PATH='${FAULT_BIN}':"$PATH"`,
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    `source '${refuseEverything}'`,
    "export FAKE_CRONTAB_READ='absent'",
    'if read_crontab_for appuser; then echo "RESOLVED present=${CRONTAB_READ_PRESENT}"; else echo UNRESOLVED; fi',
  ].join('\n'))
  assert.match(absent.stdout, /^UNRESOLVED$/m,
    `without the absence rule a box with no crontab cannot be read at all:\n${absent.stdout}${absent.stderr}`)
})

for (const [where, src, user] of FAULT_ENTRYPOINTS) {
  test(`[crontab-lock-fence] ${where}: the cron fence ABORTS on an unresolved read, before the database fence and the migration`, async () => {
    // The static half: this is a fence whose whole job is to be finished before those two steps.
    const lines = src.split('\n')
    const at = (re: RegExp, from = 0): number => {
      const i = lines.findIndex((line, n) => n >= from && re.test(line))
      assert.notEqual(i, -1, `${where} must contain ${re}`)
      return i
    }
    const fenceCall = at(/^\s*fence_cron$/)
    assert.ok(fenceCall < at(/prisma migrate deploy --schema prisma\/schema\.prisma/, fenceCall),
      `${where} fences cron before the schema moves, so a fence that returns 0 without fencing is a migration under live cron writers`)
    assert.ok(fenceCall < at(/fence_db_connections|check-db-writers\.mjs/, fenceCall),
      `${where} fences cron before the database fence, which is the step the cron entries would defeat`)

    // The dynamic half: the shipped fence, against a crontab whose read cannot be resolved.
    const functions = ['fsync_path', 'publish_cron_backup', 'fence_cron_locked', 'fence_cron']
    const body = 'fence_cron\necho "REACHED-THE-DATABASE-FENCE"'

    writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)
    rmSync(FAULT_BACKUP, { force: true })
    const refused = await sh(`export FAKE_CRONTAB_READ=denied\n${faultProgram(where, src, body, { functions })}`)

    assert.equal(refused.code, 9, `an unresolved read must stop the run:\n${refused.stdout}${refused.stderr}`)
    assert.doesNotMatch(refused.stdout, /REACHED-THE-DATABASE-FENCE/,
      'and stop it HERE — nothing after the fence may run')
    assert.match(refused.stderr, /NOTHING HAS BEEN MIGRATED/,
      `and say so in the terms the operator needs:\n${refused.stderr}`)
    assert.match(refused.stderr, /must be privileged to use -u/,
      'and quote what the read actually said')
    assert.equal(faultCrontabText(), FAULT_ORIGINAL, 'refusing means writing nothing')
    assert.equal(existsSync(FAULT_BACKUP), false, 'and taking no backup it would later restore from')

    // CONTROL. The same program on a crontab that reads fine fences it and carries on, so the
    // refusal above is about the read and not about the program being broken.
    writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)
    rmSync(FAULT_BACKUP, { force: true })
    const fenced = await sh(`export FAKE_CRONTAB_READ=ok\n${faultProgram(where, src, body, { functions })}`)
    assert.equal(fenced.code, 0, `a readable crontab must still be fenced:\n${fenced.stderr}`)
    assert.match(fenced.stdout, /REACHED-THE-DATABASE-FENCE/)
    assert.match(faultCrontabText(), /^#DEPLOY-FENCE# \*\/5 \* \* \* \* \/usr\/bin\/true$/m,
      'and the active line really must be commented out')

    // …and a crontab that is genuinely ABSENT is neither refused nor fenced. Without this the
    // refusal could be a fence that stops on every box that has no crontab, which is every box
    // the installer has not run on yet.
    rmSync(FAULT_CRONTAB, { force: true })
    rmSync(FAULT_BACKUP, { force: true })
    const none = await sh(`export FAKE_CRONTAB_READ=absent\n${faultProgram(where, src, body, { functions })}`)
    assert.equal(none.code, 0, `an absent crontab must not stop the run:\n${none.stdout}${none.stderr}`)
    assert.match(none.stdout, /REACHED-THE-DATABASE-FENCE/, 'the cutover carries on')
    assert.equal(faultCrontabText(), '', 'and nothing was written to a crontab that does not exist')
    assert.equal(existsSync(FAULT_BACKUP), false, 'and no backup was taken of nothing')
  })

  test(`[crontab-lock-fence] MUTATION: ${where}'s fence with the read suppressed calls that "no crontab" and migrates over it`, async () => {
    // THE ROUTE, RUN. The read put back the way it stood before this round, at the shipped site.
    const functions = ['fsync_path', 'publish_cron_backup', 'fence_cron_locked', 'fence_cron']
    const body = 'fence_cron\necho "REACHED-THE-DATABASE-FENCE"'
    writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)
    rmSync(FAULT_BACKUP, { force: true })

    const run = await sh(`export FAKE_CRONTAB_READ=denied\n${faultProgram(where, src, body,
      { functions, mutate: failOpenReadMutation(user) })}`)

    assert.equal(run.code, 0, `the suppressed read completes without complaint:\n${run.stderr}`)
    assert.match(run.stdout, /REACHED-THE-DATABASE-FENCE/,
      'THE FINDING: the cutover walks on into the database fence and the migration')
    assert.equal(faultCrontabText(), FAULT_ORIGINAL,
      'and the cron entries it believes it disarmed are still active, still scheduled')
  })
}

test('[crontab-lock-fence] an unreadable crontab at the UNFENCE refuses, rather than restoring the snapshot over it', async () => {
  const functions = ['fsync_path', 'publish_cron_backup', 'fence_cron_locked', 'fence_cron',
    'unfence_cron_locked', 'unfence_cron']
  const where = 'scripts/install.sh'

  /** Fence for real, then unfence with the read in <mode>. */
  async function fenceThenUnfence(mode: string, opts: { mutate?: (s: string) => string; lib?: string } = {}) {
    writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)
    rmSync(FAULT_BACKUP, { force: true })
    const fenced = await sh(`export FAKE_CRONTAB_READ=ok\n${faultProgram(where, INSTALL_SH, 'fence_cron',
      { functions, ...opts })}`)
    assert.equal(fenced.code, 0, `the fence must complete before the unfence is asked anything:\n${fenced.stderr}`)
    assert.equal(existsSync(FAULT_BACKUP), true, 'precondition: the fence took a backup')
    const whileFenced = faultCrontabText()
    const restore = await sh(`export FAKE_CRONTAB_READ=${mode}\n${faultProgram(where, INSTALL_SH,
      'CRON_FENCED=true\nunfence_cron\necho "PLAN=${CRON_UNFENCE_PLAN}"', { functions, ...opts })}`)
    return { whileFenced, restore, final: faultCrontabText() }
  }

  // CONTROL. A readable crontab unfences, so the refusal below is not a function that refuses
  // everything.
  const good = await fenceThenUnfence('ok')
  assert.equal(good.restore.code, 0, `a readable crontab must be put back:\n${good.restore.stderr}`)
  assert.equal(good.final, FAULT_ORIGINAL, 'verbatim, because nothing wrote while it was fenced')
  assert.equal(existsSync(FAULT_BACKUP), false, 'and the backup it consumed is gone')

  // THE PROPERTY. The read cannot be resolved, so this run does not get to decide what belongs in
  // the crontab — and above all does not install a snapshot on the strength of a reading it does
  // not have.
  const blind = await fenceThenUnfence('denied')
  assert.equal(blind.restore.code, 9,
    `an unresolved read must refuse:\n${blind.restore.stdout}${blind.restore.stderr}`)
  assert.match(blind.restore.stderr, /still FENCED/,
    'and say the crontab is still fenced, which is the state it is leaving behind')
  assert.match(blind.restore.stderr, /the live crontab could not be read/, blind.restore.stderr)
  assert.match(blind.restore.stderr, /must be privileged to use -u/, 'quoting what crontab said')
  assert.equal(blind.final, blind.whileFenced,
    'REFUSING MEANS WRITING NOTHING: the fenced crontab is exactly as the unfence found it')
  assert.equal(existsSync(FAULT_BACKUP), true,
    'and the backup stays on disk, because the operator is told to settle it by hand')
})

test('[crontab-lock-fence] MUTATION: the pre-round body reads that failure as an empty crontab and restores the stale snapshot', async () => {
  // THE ROUTE, RUN, IN BOTH ITS PARTS — because the fix has two halves and each alone is enough to
  // refuse. Part one is the suppressed read at the unfence site. Part two is round 27's lost-lines
  // branch, which sent a live crontab holding nothing the projection does not straight to the
  // snapshot. Together they are the shipped code as it stood, and it discards whatever was really
  // in the crontab.
  const lib = libraryWith([[
    '  crontab_is_unmoved_since_backup "${backup}" "${live}" || unmoved=$?\n'
    + '  if [[ "${unmoved}" -eq "${CRONTAB_COMPUTE_FAILED}" ]]; then\n'
    + '    CRON_UNFENCE_PLAN="refuse"\n'
    + '    CRON_UNFENCE_REASON="${CRON_UNMOVED_REASON}"\n'
    + '    return "${CRONTAB_COMPUTE_FAILED}"\n'
    + '  fi\n'
    + '  if [[ "${unmoved}" -eq 0 ]]; then',
    '  if [[ -z "$(awk \'NR == FNR { have[$0] = 1; next } /^[[:space:]]*$/ { next } !($0 in have) { print }\''
    + ' <(crontab_fence_projection "${backup}") <(printf \'%s\\n\' "${live}"))" ]]; then',
  ]])
  const suppressUnfenceRead = (s: string): string => {
    const marker = '  read_crontab_for "${APP_USER}" || {\n'
      + '    CRON_UNFENCE_REASON="the live crontab could not be read, so nothing can establish what is in it'
      + ' and a snapshot installed on that reading would discard whatever is: ${CRONTAB_READ_REASON}"\n'
      + '    return "${CRONTAB_UNFENCE_DIVERGED}"\n'
      + '  }'
    assert.equal(s.split(marker).length - 1, 1, `scripts/install.sh must guard the unfence read:\n${marker}`)
    return s.replace(marker, '  :')
  }
  const mutate = (s: string): string =>
    suppressUnfenceRead(s).replace('  current="${CRONTAB_READ_TEXT}"\n  if ! backup=',
      '  current="$(crontab -u "${APP_USER}" -l 2>/dev/null || true)"\n  if ! backup=')

  const functions = ['fsync_path', 'publish_cron_backup', 'fence_cron_locked', 'fence_cron',
    'unfence_cron_locked', 'unfence_cron']
  writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)
  rmSync(FAULT_BACKUP, { force: true })
  const fenced = await sh(`export FAKE_CRONTAB_READ=ok\n${faultProgram('scripts/install.sh', INSTALL_SH,
    'fence_cron', { functions, mutate, lib })}`)
  assert.equal(fenced.code, 0, fenced.stderr)

  const restore = await sh(`export FAKE_CRONTAB_READ=denied\n${faultProgram('scripts/install.sh', INSTALL_SH,
    'CRON_FENCED=true\nunfence_cron\necho "PLAN=${CRON_UNFENCE_PLAN}"', { functions, mutate, lib })}`)

  assert.equal(restore.code, 0, `the pre-round body completes with no complaint:\n${restore.stderr}`)
  assert.match(restore.stdout, /PLAN=snapshot/,
    'THE FINDING: a read that failed is classified as a crontab that had lost lines')
  assert.equal(faultCrontabText(), FAULT_ORIGINAL,
    'and the pre-cutover snapshot is installed on the strength of a reading nobody has')
})

test('[crontab-lock-fence] a line DELETED while the fence was up is a write, and the unfence does not put it back', async () => {
  // Codex r28 HIGH #1, second half. Round 27 read "the live crontab holds nothing the backup does
  // not" as "nothing wrote", and restored. One of the things that produces that reading is an
  // operator who ran `crontab -e` to stop a job — and was given no error, and found it scheduled
  // again after the next deploy.
  const backup = '# an operator line\nPATH=/usr/local/bin\n*/5 * * * * /usr/bin/keep\n17 3 * * * /usr/bin/retired'
  // The fenced crontab is the SHIPPED transform of that backup, not a re-typed copy of it — and
  // the deletion is one line taken out of it, which is what `crontab -e` leaves behind.
  const projection = (await fenceProjectionOf(backup)).replace(/\n$/, '')
  const deletedOne = projection.split('\n').filter((l) => !l.includes('/usr/bin/retired')).join('\n')
  assert.equal(projection.split('\n').length - deletedOne.split('\n').length, 1,
    'precondition: exactly one line was deleted while the fence was up')

  const plan = async (live: string, lib = CRONTAB_LOCK_LIB) => sh([
    'set -uo pipefail',
    'die(){ exit 1; }',
    `source '${lib}'`,
    `backup=$(cat <<'B_EOF'\n${backup}\nB_EOF\n)`,
    `live=$(cat <<'L_EOF'\n${live}\nL_EOF\n)`,
    'if plan_crontab_unfence "$backup" "$live"; then echo "PLAN=${CRON_UNFENCE_PLAN}"; else echo "REFUSED"; fi',
    'echo "REASON=${CRON_UNFENCE_REASON}"',
  ].join('\n'))

  // CONTROL. Nothing was deleted: the live crontab IS the fence's projection of the backup, and the
  // snapshot goes back. Without this the refusal below could be a plan that refuses everything.
  const untouched = await plan(projection)
  assert.match(untouched.stdout, /PLAN=snapshot/,
    `an unmoved world still restores verbatim:\n${untouched.stdout}${untouched.stderr}`)

  // THE PROPERTY. `17 3 * * * /usr/bin/retired` was removed while the fence was up. Restoring the
  // snapshot would schedule it again.
  const deleted = await plan(deletedOne)
  assert.match(deleted.stdout, /^REFUSED$/m,
    `a deletion is a write and cannot be undone by a snapshot:\n${deleted.stdout}${deleted.stderr}`)
  assert.match(deleted.stdout, /17 3 \* \* \* \/usr\/bin\/retired/,
    'and the refusal must NAME the line, because settling this is a human job')
})

test('[crontab-lock-fence] MUTATION: round 27\'s lost-lines branch schedules the deleted job again', async () => {
  // THE ROUTE, RUN. The branch as it shipped last round: live gained nothing over the projection,
  // therefore nothing wrote, therefore install the snapshot.
  const lib = libraryWith([[
    '  crontab_is_unmoved_since_backup "${backup}" "${live}" || unmoved=$?\n'
    + '  if [[ "${unmoved}" -eq "${CRONTAB_COMPUTE_FAILED}" ]]; then\n'
    + '    CRON_UNFENCE_PLAN="refuse"\n'
    + '    CRON_UNFENCE_REASON="${CRON_UNMOVED_REASON}"\n'
    + '    return "${CRONTAB_COMPUTE_FAILED}"\n'
    + '  fi\n'
    + '  if [[ "${unmoved}" -eq 0 ]]; then',
    '  if [[ -z "$(awk \'NR == FNR { have[$0] = 1; next } /^[[:space:]]*$/ { next } !($0 in have) { print }\''
    + ' <(crontab_fence_projection "${backup}") <(printf \'%s\\n\' "${live}"))" ]]; then',
  ]])
  const backup = '# an operator line\nPATH=/usr/local/bin\n*/5 * * * * /usr/bin/keep\n17 3 * * * /usr/bin/retired'
  const live = (await fenceProjectionOf(backup)).replace(/\n$/, '')
    .split('\n').filter((l) => !l.includes('/usr/bin/retired')).join('\n')
  const run = await sh([
    'set -uo pipefail',
    'die(){ exit 1; }',
    `source '${lib}'`,
    `backup=$(cat <<'B_EOF'\n${backup}\nB_EOF\n)`,
    `live=$(cat <<'L_EOF'\n${live}\nL_EOF\n)`,
    'if plan_crontab_unfence "$backup" "$live"; then echo "PLAN=${CRON_UNFENCE_PLAN}"; else echo REFUSED; fi',
    'echo "TEXT<<"; printf "%s\\n" "${CRON_UNFENCE_TEXT}"',
  ].join('\n'))
  assert.match(run.stdout, /PLAN=snapshot/, `the lost-lines branch takes it:\n${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /17 3 \* \* \* \/usr\/bin\/retired/,
    'THE RESURRECTION: the entry the operator deleted is in the text about to be installed')
})

test('[crontab-lock-fence] the preservation check counts OCCURRENCES and respects ORDER, because cron does', async () => {
  // Codex r28 MEDIUM. Two identical entries run the job TWICE, and `PATH=`/`CRON_TZ=` apply to the
  // entries BELOW them — so "every line still exists somewhere" is not the same crontab.
  const missing = async (backup: string, candidate: string, lib = CRONTAB_LOCK_LIB) => sh([
    'set -uo pipefail',
    'die(){ exit 1; }',
    `source '${lib}'`,
    `backup=$(cat <<'B_EOF'\n${backup}B_EOF\n)`,
    `candidate=$(cat <<'C_EOF'\n${candidate}C_EOF\n)`,
    'echo "MISSING<<"',
    'crontab_unmanaged_lines_missing_from "$backup" "$candidate"',
    'echo ">>END"',
  ].join('\n'))

  const twice = '0 1 * * * /usr/bin/sweep\n0 1 * * * /usr/bin/sweep\n'
  const once = '0 1 * * * /usr/bin/sweep\n'
  const block = '# --- OTI CRON START ---\n*/7 * * * * curl "$BASE_URL/backup"\n# --- OTI CRON END ---\n'

  // CONTROL. Both occurrences present: nothing is missing. Without this the check below could be
  // one that reports everything.
  const kept = await missing(twice, `${twice}${block}`)
  assert.match(kept.stdout, /MISSING<<\n>>END/, `two kept as two must pass:\n${kept.stdout}${kept.stderr}`)

  // THE PROPERTY, ONE. Two occurrences in the backup, one in the candidate: the job would run half
  // as often, and the merge must not call that lossless.
  const halved = await missing(twice, `${once}${block}`)
  assert.match(halved.stdout, /MISSING<<\n0 1 \* \* \* \/usr\/bin\/sweep\n>>END/,
    `a duplicate reduced to one occurrence is a LOSS:\n${halved.stdout}${halved.stderr}`)

  // THE PROPERTY, TWO. Every line still exists, and the crontab means something different: the job
  // has moved above the assignment that dated it.
  const reordered = await missing('CRON_TZ=Europe/London\n0 1 * * * /usr/bin/sweep\n',
    '0 1 * * * /usr/bin/sweep\nCRON_TZ=Europe/London\n')
  assert.match(reordered.stdout, /MISSING<</, reordered.stdout)
  assert.notEqual(reordered.stdout.replace(/MISSING<<\n|>>END\n?/g, '').trim(), '',
    `moving an environment assignment past a job must not pass:\n${reordered.stdout}${reordered.stderr}`)

  // …and the same two facts reach the operator through the shipped plan, which is where they
  // decide whether the backup may be deleted.
  const planned = await sh([
    'set -uo pipefail',
    'die(){ exit 1; }',
    `source '${CRONTAB_LOCK_LIB}'`,
    `backup=$(cat <<'B_EOF'\n${twice}B_EOF\n)`,
    `live=$(cat <<'L_EOF'\n#DEPLOY-FENCE# 0 1 * * * /usr/bin/sweep\n${block}L_EOF\n)`,
    'if plan_crontab_unfence "$backup" "$live"; then echo "PLAN=${CRON_UNFENCE_PLAN}"; else echo REFUSED; fi',
  ].join('\n'))
  assert.match(planned.stdout, /^REFUSED$/m,
    `the merge must refuse rather than halve the schedule and delete the backup:\n${planned.stdout}${planned.stderr}`)
})

test('[crontab-lock-fence] MUTATION: the set-based comparison passes both of those', async () => {
  // THE ROUTE, RUN. `have[$0]` — the body as it stood before this round, appended so it overrides
  // the shipped definition and everything else runs unchanged.
  const src = `${CRONTAB_LOCK_LIB_SRC}
crontab_unmanaged_lines_missing_from() {
  local backup="$1" candidate="$2"
  awk '
    NR == FNR { have[$0] = 1; next }
    /^# --- OTI CRON START ---[ \\t\\r]*$/ { in_block = 1; next }
    /^# --- OTI CRON END ---[ \\t\\r]*$/   { in_block = 0; next }
    in_block { next }
    /^[[:space:]]*$/ { next }
    !($0 in have) { print }
  ' <(printf '%s\\n' "\${candidate}") <(printf '%s\\n' "\${backup}")
}
`
  const lib = join(FAULT_DIR, 'crontab-lock-setwise.sh')
  writeFileSync(lib, src)

  const run = async (backup: string, candidate: string) => sh([
    'set -uo pipefail',
    'die(){ exit 1; }',
    `source '${lib}'`,
    `backup=$(cat <<'B_EOF'\n${backup}B_EOF\n)`,
    `candidate=$(cat <<'C_EOF'\n${candidate}C_EOF\n)`,
    'echo "MISSING<<"; crontab_unmanaged_lines_missing_from "$backup" "$candidate"; echo ">>END"',
  ].join('\n'))

  const halved = await run('0 1 * * * /usr/bin/sweep\n0 1 * * * /usr/bin/sweep\n', '0 1 * * * /usr/bin/sweep\n')
  assert.match(halved.stdout, /MISSING<<\n>>END/,
    `THE FINDING: a set says nothing is missing while the job now runs once:\n${halved.stdout}${halved.stderr}`)

  const reordered = await run('CRON_TZ=Europe/London\n0 1 * * * /usr/bin/sweep\n',
    '0 1 * * * /usr/bin/sweep\nCRON_TZ=Europe/London\n')
  assert.match(reordered.stdout, /MISSING<<\n>>END/,
    `and says nothing is missing while the job now runs in a different timezone:\n${reordered.stdout}`)
})

/** Every crontab read in <src> whose own failure is suppressed. The rule, as a function. */
function suppressedCrontabReadsIn(name: string, src: string): string[] {
  const faults: string[] = []
  src.split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) return
    if (!/\bcrontab\b.*\s-l\b/.test(line)) return
    if (/2>\/dev\/null/.test(line)) {
      faults.push(`${name}:${i + 1} reads the crontab with its diagnostic discarded: ${line.trim()}`)
    } else if (/\|\|\s*(true|:)\b/.test(line)) {
      faults.push(`${name}:${i + 1} reads the crontab with its failure suppressed: ${line.trim()}`)
    }
  })
  return faults
}

test('[crontab-lock-fence] no entrypoint reads the crontab without going through the one reader', () => {
  const faults: string[] = []
  let reads = 0
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    const calls = src.split('\n').filter((line) => /^\s*read_crontab_for /.test(line))
    reads += calls.length
    assert.ok(calls.length >= 5,
      `${name} must route its crontab reads through read_crontab_for (found ${calls.length})`)
    faults.push(...suppressedCrontabReadsIn(name, src))
  }
  assert.deepEqual(faults, [], faults.join('\n'))

  // MUTATION, against the same rule: each way of putting one back is rejected, so the clean result
  // above is the rule working rather than a regex that matches nothing.
  for (const [what, snippet] of [
    ['the fence read', '  current="$(crontab -u "${APP_USER}" -l 2>/dev/null || true)"'],
    ['a piped read', '  if crontab -u "${APP_USER}" -l 2>/dev/null | grep -q foo; then :; fi'],
    ['a read whose only suppression is `|| true`', '  current="$(crontab -u "${APP_USER}" -l || true)"'],
    ['a brace-grouped read', '  { crontab -u "${APP_USER}" -l 2>/dev/null || true; } | awk "{print}"'],
  ] as Array<[string, string]>) {
    assert.notDeepEqual(suppressedCrontabReadsIn('scripts/install.sh', `${INSTALL_SH}\n${snippet}\n`), [],
      `the sweep must reject ${what}`)
  }
  // NOT VACUOUS: the walk really did reach the reads it is a rule about.
  assert.ok(reads >= 15, `the sweep must have found the shipped reads, and found ${reads}`)
  assert.match(CRONTAB_LOCK_LIB_SRC, /^read_crontab_for\(\) \{$/m,
    'and the reader must live in the shared library, not be copied into each entrypoint')
  for (const [name, src] of SHELL_ENTRYPOINTS) {
    assert.doesNotMatch(src, /^read_crontab_for\(\) \{$/m, `${name} must not define its own copy`)
  }
})

// ---------------------------------------------------------------------------
// Codex r29 HIGH #1 — THE APPLICATION'S OWN READER FAILS CLOSED TOO
//
// The three shell entrypoints and their thirteen `crontab -l` call sites were swept last round.
// `readOwnCrontab()` in lib/crontab-reconcile.ts — the file this branch is named after — still
// resolved EVERY `execFile` error as `''`, and `applyCrontabFromSettings` spliced the managed block
// into that fabricated empty crontab and handed the result to `crontab -`. A read that failed while
// the WRITE would have succeeded therefore deleted every unmanaged operator line and reported a
// successful reconciliation.
//
// WHAT THESE PIN, and the route each takes:
//   1. LOAD-BEARING. A reconciliation whose read fails REFUSES: no write at all, and the operator's
//      crontab is byte-for-byte what it was
//                     (backup-schedule.tsx -> saveBackupScheduleSettings -> reconcileCrontab
//                      -> applyCrontabFromSettings -> readOwnCrontabResult)
//   2. LOAD-BEARING. A genuinely ABSENT crontab still reconciles, so the refusal above is a
//      decision rather than a reader that refuses everything                     (same route)
//   3. MUTATION. The pre-fix reader, run against the same failing shim, produces the crontab that
//      would have been written — and the operator's line is not in it
//                                        (the shipped spliceOtiBlock over the pre-fix read)
// ---------------------------------------------------------------------------

/** The operator's own entry: the thing a fabricated empty read deletes. */
const APP_OPERATOR_LINE = '17 3 * * * /usr/local/bin/operator-only'

// DYNAMIC, like every other import in this file: a static one is hoisted above the `mock.module`
// calls above, so the real `@/lib/db` would be pulled in before the double is registered.
const crontabSync = () => import('@/lib/crontab-sync')
const crontabReconcile = () => import('@/lib/crontab-reconcile')

async function withReadMode<T>(mode: string | null, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.OTI_TEST_CRONTAB_READ
  if (mode === null) delete process.env.OTI_TEST_CRONTAB_READ
  else process.env.OTI_TEST_CRONTAB_READ = mode
  try {
    return await fn()
  } finally {
    if (saved === undefined) delete process.env.OTI_TEST_CRONTAB_READ
    else process.env.OTI_TEST_CRONTAB_READ = saved
  }
}

test('[crontab-lock-fence] a reconciliation whose crontab READ fails writes nothing, and says so', async () => {
  // A crontab that already holds an operator entry the app does not manage. This is the whole
  // stake: it exists nowhere but here.
  writeFileSync(CRONTAB_FILE, `${APP_OPERATOR_LINE}\n`)
  rmSync(JOURNAL, { force: true })

  // CONTROL, FIRST. With the read working, this exact save reconciles and the operator line
  // SURVIVES the splice — so the refusal below is about the failed read and not about the fixture.
  const control = await withReadMode(null, () => saveBackup(true))
  assert.deepEqual(control, { status: 'saved' },
    `precondition: an ordinary save must reconcile:\n${JSON.stringify(control)}`)
  assert.ok(crontabText().includes(APP_OPERATOR_LINE),
    `precondition: a working read preserves the operator line:\n${crontabText()}`)
  assert.ok(backupLineInstalled(), 'precondition: and it installs the managed job')
  const preserved = crontabText()
  const writesBefore = journal().filter((l) => l === 'write-start').length

  // THE PROPERTY. `crontab -l` fails — not absent, FAILED — while `crontab -` would still have
  // worked perfectly. Nothing may be written.
  const refused = await withReadMode('denied', () => saveBackup(false))
  assert.equal(refused.status, 'post-commit-failed',
    `a reconciliation over an unreadable crontab must not report success:\n${JSON.stringify(refused)}`)
  assert.equal(refused.status === 'post-commit-failed' && refused.step, 'scheduler',
    'and the operator must be told it is the SCHEDULER that is behind')
  assert.match(refused.status === 'post-commit-failed' ? refused.error : '', /could not be read/,
    `and it must say WHY, naming the read:\n${JSON.stringify(refused)}`)
  assert.equal(crontabText(), preserved,
    `THE FINDING: the crontab must be untouched, operator line and all:\n${crontabText()}`)
  assert.equal(journal().filter((l) => l === 'write-start').length, writesBefore,
    'and `crontab -` must not have been invoked at all — the shim journals every invocation')

  // The same for a failure that says nothing whatsoever, which is the shape a timeout or a killed
  // child arrives in.
  const silent = await withReadMode('silent', () => saveBackup(false))
  assert.equal(silent.status, 'post-commit-failed',
    `a read that fails silently is still a failed read:\n${JSON.stringify(silent)}`)
  assert.equal(crontabText(), preserved, `and still writes nothing:\n${crontabText()}`)
})

test('[crontab-lock-fence] a crontab that is genuinely ABSENT still reconciles — the refusal is a decision', async () => {
  // The other direction, and it is not decoration: a reader that treated every non-zero exit as a
  // failure would stop the scheduler working on every fresh box, which have no crontab at all.
  rmSync(CRONTAB_FILE, { force: true })
  rmSync(JOURNAL, { force: true })

  const saved = await withReadMode('absent', () => saveBackup(true))
  assert.deepEqual(saved, { status: 'saved' },
    `"no crontab for <user>" is an ANSWER and must reconcile:\n${JSON.stringify(saved)}`)
  assert.ok(backupLineInstalled(),
    `and the managed job must actually be scheduled:\n${crontabText()}`)
  assert.ok(crontabText().includes((await crontabSync()).OTI_CRON_START_MARKER),
    `written as a managed block:\n${crontabText()}`)
  assert.equal(journal().filter((l) => l === 'write-start').length, 1,
    'exactly one write, into a crontab that provably had nothing in it')
})

test('[crontab-lock-fence] MUTATION: the pre-fix reader turns that failure into an empty crontab, and the splice deletes the operator line', async () => {
  // THE ROUTE, RUN. `readOwnCrontab`'s body as it shipped last round — `resolve(err ? '' : stdout)`
  // — against the SAME shim in the SAME failing state, feeding the SHIPPED splice. Nothing is
  // described: the text that would have been handed to `crontab -` is built here and inspected.
  const preFixRead = (): Promise<string> => new Promise<string>((resolve) => {
    execFile('crontab', ['-l'], { timeout: 5000 }, (err, stdout) => {
      resolve(err ? '' : String(stdout))
    })
  })

  writeFileSync(CRONTAB_FILE, `${APP_OPERATOR_LINE}\n`)
  const blockLines = ['# --- OTI CRON START ---', '0 1 * * * /usr/bin/managed', '# --- OTI CRON END ---']
  const { spliceOtiBlock } = await crontabSync()
  const { readOwnCrontabResult } = await crontabReconcile()

  // CONTROL. With the read working, the pre-fix reader and the shipped one agree, and the splice
  // keeps the operator line — so the loss below is caused by the FAILURE, not by the splice.
  const workingRead = await withReadMode(null, preFixRead)
  assert.ok(workingRead.includes(APP_OPERATOR_LINE), 'precondition: a working read returns the crontab')
  assert.ok(spliceOtiBlock(workingRead, blockLines).includes(APP_OPERATOR_LINE),
    'precondition: and the splice preserves it')

  // THE MUTATION. The read fails; the pre-fix body reports an empty crontab; the splice has nothing
  // to preserve, and `crontab -` would have installed exactly this.
  const wouldHaveWritten = await withReadMode('denied', async () =>
    spliceOtiBlock(await preFixRead(), blockLines))
  assert.ok(!wouldHaveWritten.includes(APP_OPERATOR_LINE),
    `THE LOSS: the operator's only copy of ${APP_OPERATOR_LINE} is not in the text that would have been installed:\n${wouldHaveWritten}`)

  // …and the SHIPPED reader, given the identical failure, produces no text to splice at all.
  const shipped = await withReadMode('denied', () => readOwnCrontabResult())
  assert.equal(shipped.resolved, false,
    `the shipped reader must refuse where the pre-fix one fabricated:\n${JSON.stringify(shipped)}`)

  // …while the benign absence still resolves, which is the boundary the whole rule turns on. The
  // shim's `absent` mode is absent only while there is no crontab, so this asks the question over a
  // host that genuinely has none rather than over a fixed answer.
  rmSync(CRONTAB_FILE, { force: true })
  const absent = await withReadMode('absent', () => readOwnCrontabResult())
  assert.deepEqual(absent, { resolved: true, text: '', present: false },
    `and an absent crontab resolves as an empty one:\n${JSON.stringify(absent)}`)
})

test('[crontab-lock-fence] no application code path reads the crontab without discriminating the failure', async () => {
  // The repository walk, so the next reader added is not a fourth instance of this. `execFile` /
  // `spawn` in the app are allowed; resolving one's ERROR to an empty or default value is not.
  const reconcileSrc = readFileSync(join(REPO_ROOT, 'lib/crontab-reconcile.ts'), 'utf8')
  assert.doesNotMatch(reconcileSrc, /resolve\(\s*err\s*\?\s*''/,
    'lib/crontab-reconcile.ts must not resolve a failed read to the empty string')
  assert.match(reconcileSrc, /isNoCrontabDiagnostic\(/,
    'and it must decide absence with the SAME rule the shell reader uses')

  // The refusal has to come BEFORE the splice, or it is not a refusal.
  const refusalAt = reconcileSrc.indexOf('if (!read.resolved)')
  const spliceAt = reconcileSrc.indexOf('spliceOtiBlock(read.text')
  assert.ok(refusalAt > 0 && spliceAt > refusalAt,
    'applyCrontabFromSettings must abort on an unresolved read before spliceOtiBlock')

  // And nothing anywhere still imports the fabricating reader.
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) return []
    const full = join(dir, e.name)
    if (e.isDirectory()) return walk(full)
    return e.name.endsWith('.ts') || e.name.endsWith('.tsx') ? [full] : []
  })
  const sources = [...walk(join(REPO_ROOT, 'lib')), ...walk(join(REPO_ROOT, 'app'))]
  assert.ok(sources.length > 200, `the walk must actually reach the source tree, saw ${sources.length}`)
  const offenders = sources.filter((f) => /\breadOwnCrontab\b(?!Result)/.test(readFileSync(f, 'utf8')))
  assert.deepEqual(offenders, [], `these still call the fabricating reader:\n${offenders.join('\n')}`)
})

// ---------------------------------------------------------------------------
// Codex r29 HIGH #2 — A MISSING `crontab` BINARY IS NOT AN ABSENT SCHEDULE
//
// `command -v crontab >/dev/null 2>&1 || return 0` opened every cutover fence, on the reasoning
// that a host with no client binary has no per-user crontabs. That reasoning is wrong, and the
// mistake is the point: `crontab(1)` is an EDITOR. The daemon reads the spool directly and keeps
// what it read in memory, so removing the client unschedules nothing — the run walked into the
// database fence and the migration with the schedule fully live.
//
// WHAT THESE PIN, and the route each takes:
//   1. LOAD-BEARING. The cutover fence ABORTS when `crontab` is unavailable and the absence of a
//      schedule cannot be proved, in all three entrypoints        (fence_cron -> require_crontab_command)
//   2. the proof is not vacuous in either direction: it can RETURN 2 (proved), and each of the
//      three things it checks can independently withhold that                (require_crontab_command)
//   3. MUTATION. With the old guard restored, the fence reports success over a live spool entry
// ---------------------------------------------------------------------------

// THE HOST BEING MODELLED IS ONE THAT LOST `crontab`, NOT ONE THAT HAS NOTHING. Everything the
// proof needs to run is here and real; only the client binary is absent. A PATH stripped of `pgrep`
// and `ls` as well would make every probe below refuse for the wrong reason, and the proof branch
// would never be reached at all.
const NO_CRONTAB_BIN = join(FAULT_DIR, 'bin-without-crontab')
mkdirSync(NO_CRONTAB_BIN, { recursive: true })
// The relocation added `mkdir`, `stat` and `chmod`: the crontab lock is now PREPARED beneath the
// root-owned cutover namespace, and the walk that creates and proves it needs them. Without them
// every probe below refuses at the preparation and never reaches the branch it is about.
for (const tool of ['pgrep', 'ls', 'id', 'mktemp', 'cat', 'rm', 'sed', 'tr', 'awk', 'grep', 'flock',
  'mkdir', 'stat', 'chmod']) {
  const real = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].map((d) => join(d, tool)).find((c) => existsSync(c))
  if (real) symlinkSync(real, join(NO_CRONTAB_BIN, tool))
}
for (const needed of ['pgrep', 'ls', 'mkdir', 'stat', 'chmod', 'flock']) {
  assert.ok(existsSync(join(NO_CRONTAB_BIN, needed)),
    `the no-crontab host must still have \`${needed}\`: without it a probe here refuses for a reason `
    + 'that has nothing to do with the missing crontab client')
}
assert.ok(!existsSync(join(NO_CRONTAB_BIN, 'crontab')), 'and it must NOT have a crontab client')

/** Same shipped prelude, with `crontab` genuinely absent from PATH rather than stubbed to fail. */
function withoutCrontabOnPath(program: string): string {
  const line = `PATH='${FAULT_BIN}':"$PATH"`
  assert.equal(program.split(line).length - 1, 1, 'the harness must set PATH exactly once')
  return program.replace(line, `PATH='${NO_CRONTAB_BIN}'`)
}

for (const [where, src] of FAULT_ENTRYPOINTS.map(([w, s]) => [w, s] as [string, string])) {
  test(`[crontab-lock-fence] ${where}: an unavailable \`crontab\` ABORTS the cutover fence`, async () => {
    // PRECONDITION. `crontab` really is unreachable on the PATH this runs with — otherwise the
    // abort below would be about something else entirely.
    const gone = await sh(`PATH='${NO_CRONTAB_BIN}' command -v crontab`)
    assert.notEqual(gone.code, 0, 'the empty bin directory must not resolve a crontab')

    const run = await sh(faultProgram(where, src, 'fence_cron', {
      functions: ['fence_cron'],
      mutate: withoutCrontabOnPath,
    }))
    assert.equal(run.code, 9,
      `the fence must die rather than return success:\n${run.stdout}${run.stderr}`)
    assert.match(run.stderr, /NOTHING HAS BEEN MIGRATED/,
      `and it must say the migration did not happen:\n${run.stderr}`)
    assert.match(run.stderr, /crontab.*not installed/,
      `naming what could not be established:\n${run.stderr}`)

    // CONTROL. With `crontab` on PATH the same function does NOT die here, so the abort is caused
    // by the missing binary and not by a fence that refuses everything.
    writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)
    const present = await sh(`export FAKE_CRONTAB_READ=ok\n${faultProgram(where, src,
      'require_crontab_command "$APP_USER"; echo "RC=$?"', { functions: [] })}`)
    assert.match(present.stdout, /^RC=0$/m,
      `with the binary present nothing is refused:\n${present.stdout}${present.stderr}`)
  })
}

/**
 * The shipped library with the ROOT gate stood down, so the spool search below actually runs.
 * `EUID` is readonly in bash and cannot be assigned, and the alternative — a test-only environment
 * hook in the shipped helper — would be a branch production can take. This edits the real source,
 * the same way every other mutation in this file does, and `libraryWith` fails if the line it is
 * asked to replace is not there exactly once.
 */
const ROOT_GATE = '  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then'
const asRootLib = () => libraryWith([[ROOT_GATE, '  if false; then']])

test('[crontab-lock-fence] MUTATION: the old guard reports "no cron writers to fence" over a live spool entry', async () => {
  // THE ROUTE, RUN. The exact line every entrypoint opened its fence with, put back.
  const spool = mkdtempSync(join(FAULT_DIR, 'spool-'))
  writeFileSync(join(spool, 'appuser'), '*/5 * * * * /usr/bin/still-scheduled\n')

  const preFix = (program: string): string =>
    withoutCrontabOnPath(program) + '\nfence_cron() { command -v crontab >/dev/null 2>&1 || return 0; echo UNREACHED; }'
  const run = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    'fence_cron\necho "FENCE_RC=$?"', { functions: [], mutate: preFix }))
  assert.match(run.stdout, /^FENCE_RC=0$/m,
    `THE FINDING: the fence reports success and the cutover proceeds:\n${run.stdout}${run.stderr}`)
  assert.doesNotMatch(run.stdout, /UNREACHED/, 'and it returned at the guard, having fenced nothing')

  // …and the shipped helper, asked about the same host, refuses and NAMES the spool entry that
  // makes the absence unprovable.
  const shipped = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    `CRON_SPOOL_ROOTS=('${spool}')\nCRON_DAEMON_NAMES=(no-such-daemon-xyz)\nrequire_crontab_command appuser; echo "RC=$?"\necho "WHY=${'$'}{CRONTAB_COMMAND_REASON}"`,
    { functions: [], mutate: withoutCrontabOnPath, lib: asRootLib() }))
  assert.match(shipped.stdout, /^RC=1$/m,
    `the shipped helper must refuse:\n${shipped.stdout}${shipped.stderr}`)
  assert.match(shipped.stdout, new RegExp(`WHY=.*${spool}/appuser EXISTS`),
    `naming the spooled schedule the missing client cannot reach:\n${shipped.stdout}`)
})

test('[crontab-lock-fence] the no-binary proof is not vacuous: each thing it checks can independently withhold it', async () => {
  const emptySpool = mkdtempSync(join(FAULT_DIR, 'spool-empty-'))
  const NO_DAEMON = 'CRON_DAEMON_NAMES=(no-such-daemon-xyz)'
  const probe = (body: string, lib: string) => sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    `${body}\nrequire_crontab_command appuser; echo "RC=$?"\necho "WHY=${'$'}{CRONTAB_COMMAND_REASON}"`,
    { functions: [], mutate: withoutCrontabOnPath, lib }))

  // THE PROVED CASE, so the refusals below are decisions rather than a helper that always refuses.
  // Root, no spool entry, and a daemon name nothing is running under.
  const proved = await probe(`CRON_SPOOL_ROOTS=('${emptySpool}')\n${NO_DAEMON}`, asRootLib())
  assert.match(proved.stdout, /^RC=2$/m,
    `a genuinely cron-less host must be PROVABLE, or the fence can never run without the binary:\n${proved.stdout}${proved.stderr}`)

  // (a) NOT ROOT — the spool is mode 1730 and an unlistable directory reads as an empty one. This
  // one needs no mutation at all: the test runner is not root, and the SHIPPED library refuses.
  const unprivileged = await probe(`CRON_SPOOL_ROOTS=('${emptySpool}')\n${NO_DAEMON}`, CRONTAB_LOCK_LIB)
  assert.match(unprivileged.stdout, /^RC=1$/m, `not being root must withhold the proof:\n${unprivileged.stdout}`)
  assert.match(unprivileged.stdout, /WHY=.*not running as root/, unprivileged.stdout)

  // (b) A DAEMON IS RUNNING. `sleep` stands in for `cron` here, and it is a real running process
  // found by the real `pgrep` — the check is exercised, not simulated.
  const daemon = spawn('sleep', ['30'], { stdio: 'ignore' })
  try {
    // WAIT FOR THE CONDITION, not for 200ms. The condition is "pgrep can see this pid",
    // which is the very thing the shipped library is about to ask, so it is asked here directly
    // rather than approximated by a sleep that a loaded runner can outlast. The bound is a failure
    // bound: falling out of it leaves the assertion below to fail loudly, exactly as it did before.
    const deadline = Date.now() + WAIT_BOUND_MS
    while (Date.now() < deadline) {
      const { code } = await sh(`pgrep -x sleep | grep -qx '${daemon.pid}'`)
      if (code === 0) break
      await new Promise((r) => setTimeout(r, 10))
    }
    const running = await probe(`CRON_SPOOL_ROOTS=('${emptySpool}')\nCRON_DAEMON_NAMES=(sleep)`, asRootLib())
    assert.match(running.stdout, /^RC=1$/m,
      `a running daemon holds the loaded schedule in memory and must withhold the proof:\n${running.stdout}${running.stderr}`)
    assert.match(running.stdout, /WHY=.*daemon IS running/, running.stdout)
  } finally {
    daemon.kill('SIGKILL')
  }

  // (c) A SPOOL DIRECTORY THAT CANNOT BE LISTED. An unreadable directory is not an empty one.
  const sealed = mkdtempSync(join(FAULT_DIR, 'spool-sealed-'))
  chmodSync(sealed, 0o000)
  try {
    const unreadable = await probe(`CRON_SPOOL_ROOTS=('${sealed}')\n${NO_DAEMON}`, asRootLib())
    assert.match(unreadable.stdout, /^RC=1$/m,
      `an unlistable spool must withhold the proof:\n${unreadable.stdout}${unreadable.stderr}`)
    assert.match(unreadable.stdout, /WHY=.*could not be listed/, unreadable.stdout)
  } finally {
    chmodSync(sealed, 0o700)
  }

  // (d) A SPOOL ROOT THAT DOES NOT EXIST contributes nothing and is not a failure — otherwise the
  // proof could never be given on any real host, since no box has all three roots.
  const absentRoot = await probe(
    `CRON_SPOOL_ROOTS=('${emptySpool}' '${join(FAULT_DIR, 'no-such-spool-root')}')\n${NO_DAEMON}`, asRootLib())
  assert.match(absentRoot.stdout, /^RC=2$/m,
    `a spool root that is not there must not be read as a failure:\n${absentRoot.stdout}${absentRoot.stderr}`)
})

test('[crontab-lock-fence] no cutover fence, adoption or restore path still skips on a missing `crontab`', async () => {
  // The repository walk, so the fourth instance is not written next week. The bare guard is allowed
  // in exactly one place — inside require_crontab_command, which is what asks the question properly.
  for (const [where, src] of FAULT_ENTRYPOINTS.map(([w, s]) => [w, s] as [string, string])) {
    const skipping = src.split('\n')
      .map((line, i) => [i + 1, line] as [number, string])
      .filter(([, line]) => /command -v crontab >\/dev\/null 2>&1 \|\| (return 0|\{)/.test(line))
    assert.deepEqual(skipping, [],
      `${where} still reads a missing crontab client as an absent schedule:\n`
      + skipping.map(([n, l]) => `  ${n}: ${l.trim()}`).join('\n'))
  }
  // …and the one legitimate holder of the bare guard is the helper itself.
  assert.match(CRONTAB_LOCK_LIB_SRC, /if ! command -v crontab >\/dev\/null 2>&1; then/,
    'require_crontab_command / read_crontab_for must still be the place the question is asked')
})

// ---------------------------------------------------------------------------
// Codex r29 HIGH #3 — AN UNCLOSED MARKER MUST NOT HIDE OPERATOR LINES FROM THE LOSS CHECK
//
// The backup parser set `b_block` at a START and cleared it only at an END, so for a marker with no
// END every later line was excluded as managed. Codex reproduced it: a backup with an unclosed OTI
// marker followed by `17 3 * * * /usr/local/bin/operator-only`, that entry removed from the live
// projection, `plan_crontab_unfence` returning PLAN=merge with the entry gone — and the caller then
// installs the merge and DELETES the backup that held the only copy.
//
// That failure mode aligns exactly with the case these recovery paths exist for: a half-written
// fence is how an unclosed marker gets into a crontab in the first place.
//
// THE SEMANTICS CHOSEN. An unclosed START does not mean "everything after this is managed". It
// means THE EXTENT OF THE BLOCK IS UNKNOWN, and unknown extent is not a licence to claim territory.
// Within [START .. next START / EOF) only the marker, a stray END and lines POSITIVELY identified
// as our own generated output are managed; everything else stays an operator line. That is the rule
// lib/crontab-sync.ts already applies when it STRIPS blocks, which is what makes the two directions
// agree: a line the application would preserve is a line whose disappearance this refuses to call
// lossless.
//
// WHAT THESE PIN, and the route each takes:
//   1. LOAD-BEARING. An operator line after an unclosed START is visible to the loss check, and the
//      unfence REFUSES rather than merging it away
//                                (plan_crontab_unfence -> crontab_unmanaged_lines_missing_from)
//   2. the rule is bounded, not inverted: our OWN remnants after an unclosed START are still
//      managed, so an ordinary reconciliation still merges
//   3. the shell rule and the application's stripper agree on the same crontab
//                                (crontab_unmanaged_lines_missing_from vs stripOtiBlocks)
//   4. MUTATION. The pre-fix parser merges, omits the entry, and reports the merge as lossless
// ---------------------------------------------------------------------------

const UNCLOSED_OPERATOR_LINE = '17 3 * * * /usr/local/bin/operator-only'
/** The generated job line, with the exact signature the builder emits — our own remnant. */
const GENERATED_JOB = '0 2 * * * curl -s -H "Authorization: Bearer $CRON_SECRET" "$BASE_URL/api/cron/backup"'
/** A backup whose managed block was never closed, with the operator's own entry below it. */
const UNCLOSED_BACKUP = ['# --- OTI CRON START ---', GENERATED_JOB, UNCLOSED_OPERATOR_LINE].join('\n')

function missingFrom(backup: string, candidate: string, lib = CRONTAB_LOCK_LIB) {
  return sh([
    'set -uo pipefail',
    'die(){ exit 1; }',
    `source '${lib}'`,
    `backup=$(cat <<'B_EOF'\n${backup}\nB_EOF\n)`,
    `candidate=$(cat <<'C_EOF'\n${candidate}\nC_EOF\n)`,
    'echo "MISSING<<"',
    'crontab_unmanaged_lines_missing_from "$backup" "$candidate"',
    'echo ">>END"',
  ].join('\n'))
}

test('[crontab-lock-fence] an operator line below an UNCLOSED managed block is still visible to the loss check', async () => {
  // A candidate that replaced the managed block properly and, in doing so, lost the operator entry
  // that was sitting inside the region the old parser called managed.
  const candidate = ['# --- OTI CRON START ---', GENERATED_JOB, '# --- OTI CRON END ---'].join('\n')

  // CONTROL, FIRST. The same operator line kept: nothing is missing. Without this the refusal below
  // could be a check that reports every line of every backup.
  const kept = await missingFrom(UNCLOSED_BACKUP, `${candidate}\n${UNCLOSED_OPERATOR_LINE}`)
  assert.match(kept.stdout, /MISSING<<\n>>END/,
    `an operator line still present must not be reported lost:\n${kept.stdout}${kept.stderr}`)

  // THE PROPERTY. It is gone, and the check must see it.
  const lost = await missingFrom(UNCLOSED_BACKUP, candidate)
  assert.match(lost.stdout, new RegExp(`MISSING<<\\n${UNCLOSED_OPERATOR_LINE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n>>END`),
    `THE FINDING: an unclosed START must not conceal the operator's entry:\n${lost.stdout}${lost.stderr}`)

  // …and it reaches the operator through the SHIPPED plan, which is where the decision to install
  // the merge and delete the backup is actually taken.
  const projection = (await fenceProjectionOf(UNCLOSED_BACKUP)).replace(/\n$/, '')
  assert.ok(projection.includes(`#DEPLOY-FENCE# ${UNCLOSED_OPERATOR_LINE}`),
    `precondition: the fence marks the operator line:\n${projection}`)
  const live = projection.split('\n').filter((l) => !l.includes('operator-only')).join('\n')
    .concat('\n# --- OTI CRON END ---')
  const planned = await sh([
    'set -uo pipefail',
    'die(){ exit 1; }',
    `source '${CRONTAB_LOCK_LIB}'`,
    `backup=$(cat <<'B_EOF'\n${UNCLOSED_BACKUP}\nB_EOF\n)`,
    `live=$(cat <<'L_EOF'\n${live}\nL_EOF\n)`,
    'if plan_crontab_unfence "$backup" "$live"; then echo "PLAN=${CRON_UNFENCE_PLAN}"; else echo REFUSED; fi',
    'echo "REASON=${CRON_UNFENCE_REASON}"',
  ].join('\n'))
  assert.match(planned.stdout, /^REFUSED$/m,
    `the plan must refuse rather than install a merge that drops it:\n${planned.stdout}${planned.stderr}`)
  assert.match(planned.stdout, /operator-only/,
    `and NAME the line, because settling this is a human job:\n${planned.stdout}`)
})

test('[crontab-lock-fence] the unclosed-block rule is BOUNDED, not inverted: our own remnants are still managed', async () => {
  // The opposite error would be just as bad: treat nothing after an unclosed START as managed, and
  // every ordinary reconciliation — which legitimately replaces the generated job line — starts
  // refusing, leaving operators to settle a divergence that is not one.
  const replaced = ['# --- OTI CRON START ---',
    GENERATED_JOB.replace('0 2 * * *', '0 5 * * *'),
    '# --- OTI CRON END ---',
    UNCLOSED_OPERATOR_LINE].join('\n')
  const run = await missingFrom(UNCLOSED_BACKUP, replaced)
  assert.match(run.stdout, /MISSING<<\n>>END/,
    `a rescheduled managed job is not a lost operator line:\n${run.stdout}${run.stderr}`)
})

test('[crontab-lock-fence] the shell loss check and the application stripper agree on an unclosed block', async () => {
  // The two directions of one rule. Whatever `stripOtiBlocks` PRESERVES is what the loss check must
  // be prepared to report as lost; a line the app throws away must not be demanded back.
  const { stripOtiBlocks } = await crontabSync()
  const preserved = stripOtiBlocks(UNCLOSED_BACKUP).split('\n').filter((l) => l.trim() !== '')
  assert.deepEqual(preserved, [UNCLOSED_OPERATOR_LINE],
    `the application keeps exactly the operator line from an unclosed block:\n${preserved.join('\n')}`)

  // Ask the shell the same question by handing it an EMPTY candidate: everything it considers
  // unmanaged in the backup comes back.
  const everything = await missingFrom(UNCLOSED_BACKUP, '')
  const reported = everything.stdout.replace(/^[\s\S]*MISSING<<\n/, '').replace(/>>END\n?$/, '')
    .split('\n').filter((l) => l.trim() !== '')
  assert.deepEqual(reported, preserved,
    `the shell must call exactly the same lines unmanaged as the application preserves:\n`
    + `shell: ${JSON.stringify(reported)}\napp:   ${JSON.stringify(preserved)}`)
})

test('[crontab-lock-fence] MUTATION: the pre-fix parser merges the operator line away and calls it lossless', async () => {
  // THE ROUTE, RUN. The body as it shipped last round: one streaming pass in which `b_block` is set
  // at a START and cleared only at an END, so an unclosed marker excludes the rest of the file.
  const lib = join(FAULT_DIR, `crontab-lock-preround-${Date.now()}.sh`)
  writeFileSync(lib, `${CRONTAB_LOCK_LIB_SRC}
crontab_unmanaged_lines_missing_from() {
  local backup="$1" candidate="$2"
  awk '
    function is_start(x) { return x ~ /^# --- OTI CRON START ---[ \\t\\r]*$/ }
    function is_end(x)   { return x ~ /^# --- OTI CRON END ---[ \\t\\r]*$/ }
    function is_blank(x) { return x ~ /^[[:space:]]*$/ }
    NR == FNR {
      if (is_start($0)) { c_block = 1; next }
      if (is_end($0))   { c_block = 0; next }
      if (c_block || is_blank($0)) next
      cand[++m] = $0
      next
    }
    {
      if (is_start($0)) { b_block = 1; next }
      if (is_end($0))   { b_block = 0; next }
      if (b_block || is_blank($0)) next
      back[++n] = $0
    }
    END {
      cursor = 1
      for (i = 1; i <= n; i++) {
        j = cursor
        while (j <= m && cand[j] != back[i]) j++
        if (j <= m) { cursor = j + 1 } else { print back[i] }
      }
    }
  ' <(printf '%s\\n' "\${candidate}") <(printf '%s\\n' "\${backup}")
}
`)

  const candidate = ['# --- OTI CRON START ---', GENERATED_JOB, '# --- OTI CRON END ---'].join('\n')
  const blind = await missingFrom(UNCLOSED_BACKUP, candidate, lib)
  assert.match(blind.stdout, /MISSING<<\n>>END/,
    `THE FINDING: the pre-fix parser reports nothing lost:\n${blind.stdout}${blind.stderr}`)

  // …and the shipped plan built on it MERGES, installing a crontab the operator's entry is not in.
  const projection = (await fenceProjectionOf(UNCLOSED_BACKUP)).replace(/\n$/, '')
  const live = projection.split('\n').filter((l) => !l.includes('operator-only')).join('\n')
    .concat('\n# --- OTI CRON END ---')
  const planned = await sh([
    'set -uo pipefail',
    'die(){ exit 1; }',
    `source '${lib}'`,
    `backup=$(cat <<'B_EOF'\n${UNCLOSED_BACKUP}\nB_EOF\n)`,
    `live=$(cat <<'L_EOF'\n${live}\nL_EOF\n)`,
    'if plan_crontab_unfence "$backup" "$live"; then echo "PLAN=${CRON_UNFENCE_PLAN}"; else echo REFUSED; fi',
    'echo "TEXT<<"; printf "%s\\n" "${CRON_UNFENCE_TEXT}"',
  ].join('\n'))
  assert.match(planned.stdout, /PLAN=merge/,
    `the merge is taken:\n${planned.stdout}${planned.stderr}`)
  assert.doesNotMatch(planned.stdout.replace(/^[\s\S]*TEXT<</, ''), /operator-only/,
    'THE LOSS: the text about to be installed no longer holds the operator entry, and the backup is then deleted')
})

test('[crontab-lock-fence] the shell and TypeScript managed-job signatures are the same bytes', async () => {
  // The shared awk rule assembles the signature out of pieces so the dollars never look like shell
  // expansions to the entrypoint scan in tests/scripts/deploy-order.test.ts. That assembly is the
  // kind of thing that drifts silently — a stray space would make `isRemnant` match nothing, and
  // every generated line inside a malformed block would then count as an operator entry, so every
  // reconciliation over such a block would start refusing. It is therefore EVALUATED by a real awk
  // against the constant the block builder actually emits.
  //
  // The subject goes in through the environment and comes back through ENVIRON[], so no quoting
  // layer between TypeScript, bash and awk can alter the bytes being compared.
  const { MANAGED_JOB_LINE_SIGNATURE, LEGACY_MANAGED_JOB_LINE_SIGNATURE } = await crontabSync()
  const isRemnant = (subject: string) => sh([
    'set -uo pipefail',
    `source '${CRONTAB_LOCK_LIB}'`,
    "SUBJECT=$(cat <<'S_EOF'",
    subject,
    'S_EOF',
    ')',
    'export SUBJECT',
    `awk "\${CRONTAB_MANAGED_BLOCK_AWK}"'BEGIN { if (isRemnant(ENVIRON["SUBJECT"])) print "MATCHES"; else print "DIFFERS" }' </dev/null`,
  ].join('\n'))

  const generated = await isRemnant(`0 2 * * * curl -s ${MANAGED_JOB_LINE_SIGNATURE}api/cron/backup"`)
  assert.match(generated.stdout, /MATCHES/,
    `the shell rule must recognise the exact line the TypeScript builder emits:\n${generated.stdout}${generated.stderr}`)

  // AND NOT VACUOUSLY: a line that does not carry the signature must NOT be recognised, or
  // `isRemnant` would sweep operator entries out of a malformed block — which is the very loss
  // this round is closing, reintroduced from the other side.
  const operator = await isRemnant('17 3 * * * /usr/local/bin/operator-only')
  assert.match(operator.stdout, /DIFFERS/,
    `an operator line must not be taken for a generated remnant:\n${operator.stdout}${operator.stderr}`)

  // …and a single altered byte in the signature is enough to stop matching, which is what makes
  // the equality above a real comparison rather than a substring that happens to be short.
  const drifted = await isRemnant(`0 2 * * * curl -s ${MANAGED_JOB_LINE_SIGNATURE.replace('-K', '-K ')}api/cron/backup"`)
  assert.match(drifted.stdout, /DIFFERS/,
    `a drifted signature must stop matching:\n${drifted.stdout}${drifted.stderr}`)

  // THE LINES AN EARLIER VERSION WROTE (the bearer as a curl -H argument) are still ours to drop on an upgrade,
  // and a drifted copy of THAT signature stops matching too.
  const legacy = await isRemnant(`0 2 * * * curl -s ${LEGACY_MANAGED_JOB_LINE_SIGNATURE}api/cron/backup"`)
  assert.match(legacy.stdout, /MATCHES/, `the legacy signature is still recognised:\n${legacy.stdout}${legacy.stderr}`)
  const legacyDrifted = await isRemnant(`0 2 * * * curl -s ${LEGACY_MANAGED_JOB_LINE_SIGNATURE.replace('Bearer', 'Bearer ')}api/cron/backup"`)
  assert.match(legacyDrifted.stdout, /DIFFERS/, 'a drifted legacy signature stops matching')
})

// ---------------------------------------------------------------------------
// Codex r30 CRITICAL — A CRONTAB WRITE THAT WAS REJECTED IS NOT A CRONTAB THAT WAS WRITTEN
//
// `with_crontab_lock` invokes its body as `"$@" || rc=$?`, because it needs the body's status to
// tell a lock conflict from a write failure. A command on the LEFT of `||` runs with errexit
// SUSPENDED, and bash suspends it for the ENTIRE DYNAMIC EXTENT of that command — every line
// inside the called function, not merely the call. Round 26's lock wrapper therefore disarmed
// error propagation inside all fifteen `*_locked` bodies at once, silently, and the two crontab
// writes that carried no explicit check went from "covered by set -e" to "not covered by
// anything" with nothing at either site to say so:
//
//     printf '%s\n' "$fenced" | crontab -u "$APP_USER" -     <- rejected
//     CRON_FENCED=true                                       <- recorded as fenced anyway
//     ok "Cron writers fenced."                              <- and reported
//
// and the run then took the database fence and ran the migration against a LIVE schedule. The
// unfence is the mirror image and is worse: a rejected write was followed by `rm -f "$CRON_BACKUP"`
// — deleting the only copy of the operator's schedule — and by `CRON_FENCED=false`, which tells the
// unwind there is nothing left to put back.
//
// WHAT THESE PIN, and the route each takes:
//   1. LOAD-BEARING. A rejected FENCE write aborts BEFORE the database fence and the migration,
//      with CRON_FENCED still false and the backup still on disk, in all three entrypoints
//                                     (fence_cron -> with_crontab_lock -> fence_cron_locked)
//   2. MUTATION. The pre-fix body, run under a REAL `set -euo pipefail`, migrates over the live
//      schedule — with a CONTROL proving errexit is armed and the WRAPPER is what suspends it
//   3. LOAD-BEARING. A rejected UNFENCE write keeps the backup and keeps the flag, and the caller
//      prints the by-hand restore                (unfence_cron -> unfence_cron_locked)
//   4. MUTATION. The pre-fix body DELETES the backup and reports the crontab restored
//   5. the repository walk: no `*_locked` body writes the crontab except through the one helper,
//      every such call takes its status, and the roster of bodies is fixed so a SIXTEENTH cannot
//      inherit the hazard silently                                    (repository walk)
// ---------------------------------------------------------------------------

/** The fault program with a REAL `set -euo pipefail`, because the claim is about errexit. */
const withErrexit = (program: string): string => {
  assert.equal(program.split('set -uo pipefail').length - 1, 1,
    'the fault prelude must set its shell options exactly once')
  return program.replace('set -uo pipefail', 'set -euo pipefail')
}

/**
 * Put the pre-fix, UNCHECKED write back at whichever site the assembled prelude holds. Found by
 * grammar rather than by a per-entrypoint copy of the line, so it works across all three
 * spellings of ${APP_USER} and cannot silently match nothing.
 */
function unchecked(call: string) {
  return (src: string): string => {
    const start = src.indexOf('  write_crontab_for ')
    assert.notEqual(start, -1, 'the prelude must contain a checked write to un-check')
    assert.equal(src.split('  write_crontab_for ').length - 1, 1,
      'exactly one checked write must be lifted, or this mutation is ambiguous')
    const end = src.indexOf('\n  }\n', start)
    assert.ok(end > start, 'the checked write must be closed by a `  }` on its own line')
    return src.slice(0, start) + call + src.slice(end + '\n  }'.length)
  }
}

const REJECT_WRITE = 'export FAKE_CRONTAB_READ=ok\nexport FAKE_CRONTAB_WRITE=reject'
const STUB_FSYNC = 'fsync_path(){ return 0; }'

for (const [where, src, user] of FAULT_ENTRYPOINTS) {
  test(`[crontab-lock-fence] ${where}: a REJECTED fence write aborts before the database fence and the migration`, async () => {
    writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)
    rmSync(FAULT_BACKUP, { force: true })

    // THE CUTOVER SEQUENCE, in the order deploy.sh runs it. The two echoes stand for the database
    // fence and `prisma migrate deploy`: if either is printed, the schema moved while the
    // operator's cron entries were still scheduled, which is the finding.
    const run = await sh(`${REJECT_WRITE}\n` + faultProgram(where, src,
      `${STUB_FSYNC}\nfence_cron\necho DB_FENCE_TAKEN\necho MIGRATION_RAN`,
      { functions: ['publish_cron_backup', 'fence_cron_locked', 'fence_cron'], mutate: withErrexit }))

    assert.equal(run.code, 9,
      `the fence must die on a rejected write:\n${run.stdout}${run.stderr}`)
    assert.doesNotMatch(run.stdout, /DB_FENCE_TAKEN/,
      `the connection fence must not be taken over a crontab that was never fenced:\n${run.stdout}`)
    assert.doesNotMatch(run.stdout, /MIGRATION_RAN/,
      `THE FINDING: the migration must not run against a live schedule:\n${run.stdout}`)
    assert.match(run.stderr, /NOTHING HAS BEEN MIGRATED/, run.stderr)
    assert.match(run.stderr, /did NOT install the schedule it was given/,
      `and it must say the write was rejected, not blame the lock it held:\n${run.stderr}`)
    assert.match(run.stderr, /errors in crontab file/,
      `carrying the client's own diagnostic, which is the only thing that says WHY:\n${run.stderr}`)

    // THE CRONTAB IS STILL WHAT IT WAS. A rejected write installs nothing, and the run must not
    // have left a half-fenced schedule behind either.
    assert.equal(faultCrontabText(), FAULT_ORIGINAL,
      'a rejected write must leave the crontab exactly as it was')

    // THE BACKUP SURVIVES, because it is the only copy of the pre-fence schedule and the run is
    // about to hand the box back to a human.
    assert.ok(existsSync(FAULT_BACKUP), 'the backup must not be removed by a fence that failed')
    assert.equal(readFileSync(FAULT_BACKUP, 'utf8'), FAULT_ORIGINAL)

    // …AND THE FLAG IS NOT SET. Observed on the body itself, since the caller `die`s before
    // anything could print it, and it is the flag the unwind reads to decide whether to restore.
    const observed = await sh(`${REJECT_WRITE}\n` + faultProgram(where, src,
      [STUB_FSYNC, 'rc=0', 'with_crontab_lock fence_cron_locked || rc=$?',
        'echo "RC=$rc"', 'echo "FENCED=$CRON_FENCED"', 'echo "WHY=$CRON_FENCE_REASON"'].join('\n'),
      { functions: ['publish_cron_backup', 'fence_cron_locked'], mutate: withErrexit }))
    assert.match(observed.stdout, /^RC=1$/m,
      `the body must report the failure to its caller:\n${observed.stdout}${observed.stderr}`)
    assert.match(observed.stdout, /^FENCED=false$/m,
      `CRON_FENCED must not be raised by a write that was rejected:\n${observed.stdout}`)
    assert.match(observed.stdout, /^WHY=.*exited 1/m, observed.stdout)
  })
}

test('[crontab-lock-fence] MUTATION: the unchecked write records the crontab as fenced and the migration runs', async () => {
  writeFileSync(FAULT_CRONTAB, FAULT_ORIGINAL)
  rmSync(FAULT_BACKUP, { force: true })

  // THE ROUTE, RUN — the exact two lines the fence used to end with, under a REAL `set -euo
  // pipefail`, called the way the shipped code calls it: through `with_crontab_lock`.
  const preFix = (s: string) => unchecked(
    `  printf '%s\\n' "$fenced" | crontab -u "$APP_USER" -`)(withErrexit(s))
  const run = await sh(`${REJECT_WRITE}\n` + faultProgram('scripts/deploy.sh', DEPLOY_SH,
    `${STUB_FSYNC}\nfence_cron\necho DB_FENCE_TAKEN\necho MIGRATION_RAN`,
    { functions: ['publish_cron_backup', 'fence_cron_locked', 'fence_cron'], mutate: preFix }))

  assert.equal(run.code, 0,
    `THE FINDING: the rejected write is reported as a success:\n${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /DB_FENCE_TAKEN/, run.stdout)
  assert.match(run.stdout, /MIGRATION_RAN/,
    `THE FINDING: the schema moves while the operator's cron entries are still scheduled:\n${run.stdout}`)
  assert.equal(faultCrontabText(), FAULT_ORIGINAL,
    'and nothing was fenced — the schedule the migration ran under is the live one')

  // THE CONTROL THAT NAMES THE CAUSE. The SAME pre-fix body, the SAME `set -euo pipefail`, called
  // DIRECTLY instead of through the wrapper: errexit is armed, the failing pipeline aborts, and the
  // line after it never runs. So the suspension is the wrapper's, not a `set -e` that was missing —
  // which is exactly why fourteen other bodies inherited it without a word being written.
  const direct = await sh(`${REJECT_WRITE}\n` + faultProgram('scripts/deploy.sh', DEPLOY_SH,
    `${STUB_FSYNC}\nfence_cron_locked\necho REACHED_AFTER_THE_BODY`,
    { functions: ['publish_cron_backup', 'fence_cron_locked'], mutate: preFix }))
  assert.notEqual(direct.code, 0,
    `errexit must be armed in this harness, or the mutation above proves nothing:\n${direct.stdout}${direct.stderr}`)
  assert.doesNotMatch(direct.stdout, /REACHED_AFTER_THE_BODY/,
    `and it must abort at the rejected write when the wrapper is not in the way:\n${direct.stdout}`)
})

test('[crontab-lock-fence] the write-failure status is its own answer, distinct from a lock conflict and a divergence', async () => {
  const run = await sh(`source '${CRONTAB_LOCK_LIB}'\n`
    + 'echo "CONFLICT=$CRONTAB_LOCK_CONFLICT DIVERGED=$CRONTAB_UNFENCE_DIVERGED WRITE=$CRONTAB_WRITE_FAILED"')
  assert.match(run.stdout, /CONFLICT=75 DIVERGED=76 WRITE=77/,
    `a caller that cannot tell "the lock was held" from "the write was rejected" tells the operator `
    + `to look in the wrong place:\n${run.stdout}${run.stderr}`)
})

for (const [where, src, user] of FAULT_ENTRYPOINTS) {
  test(`[crontab-lock-fence] ${where}: a REJECTED unfence write keeps the backup and keeps the fence`, async () => {
    const fenced = await fenceProjectionOf(FAULT_ORIGINAL.replace(/\n$/, ''))
    writeFileSync(FAULT_CRONTAB, fenced)
    writeFileSync(FAULT_BACKUP, FAULT_ORIGINAL)

    const run = await sh(`${REJECT_WRITE}\n` + faultProgram(where, src,
      'CRON_FENCED=true\nunfence_cron\necho UNFENCE_RETURNED',
      { functions: ['unfence_cron_locked', 'unfence_cron'], mutate: withErrexit }))

    assert.equal(run.code, 9,
      `a rejected restore must stop the run rather than report success:\n${run.stdout}${run.stderr}`)
    assert.doesNotMatch(run.stdout, /UNFENCE_RETURNED/, run.stdout)
    assert.match(run.stderr, /restoring write was REJECTED/,
      `and it must say the write was rejected rather than blaming the lock:\n${run.stderr}`)
    assert.match(run.stderr, new RegExp(`crontab -u appuser ${FAULT_BACKUP}`),
      `naming the by-hand restore, which is only possible because the backup is still there:\n${run.stderr}`)

    // THE BACKUP IS THE ONLY COPY OF THE OPERATOR'S SCHEDULE. Deleting it after a rejected write is
    // the irreversible half of this finding.
    assert.ok(existsSync(FAULT_BACKUP), 'the backup must survive a rejected restore')
    assert.equal(readFileSync(FAULT_BACKUP, 'utf8'), FAULT_ORIGINAL)
    assert.equal(faultCrontabText(), fenced, 'and the crontab is still fenced, which is what the message says')

    // …and the flag stays TRUE, so the unwind still knows there is a fence to undo.
    const observed = await sh(`${REJECT_WRITE}\n` + faultProgram(where, src,
      ['CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
        'echo "RC=$rc"', 'echo "FENCED=$CRON_FENCED"'].join('\n'),
      { functions: ['unfence_cron_locked'], mutate: withErrexit }))
    assert.match(observed.stdout, /^RC=77$/m,
      `the body must return the write-failure status, not the divergence one:\n${observed.stdout}${observed.stderr}`)
    assert.match(observed.stdout, /^FENCED=true$/m,
      `CRON_FENCED must not be cleared while the crontab is still fenced:\n${observed.stdout}`)
  })
}

test('[crontab-lock-fence] MUTATION: the unchecked unfence deletes the backup and reports the crontab restored', async () => {
  const fenced = await fenceProjectionOf(FAULT_ORIGINAL.replace(/\n$/, ''))
  writeFileSync(FAULT_CRONTAB, fenced)
  writeFileSync(FAULT_BACKUP, FAULT_ORIGINAL)

  const preFix = (s: string) => unchecked(
    `  printf '%s\\n' "$CRON_UNFENCE_TEXT" | crontab -u "$APP_USER" -`)(withErrexit(s))
  const run = await sh(`${REJECT_WRITE}\n` + faultProgram('scripts/deploy.sh', DEPLOY_SH,
    ['CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "FENCED=$CRON_FENCED"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: preFix }))

  assert.match(run.stdout, /^RC=0$/m,
    `THE FINDING: the rejected restore returns success:\n${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /^FENCED=false$/m,
    'THE FINDING: and the unwind is told there is no fence left to undo')
  assert.equal(existsSync(FAULT_BACKUP), false,
    'THE FINDING: the only copy of the operator schedule is deleted after a write that installed nothing')
  assert.equal(faultCrontabText(), fenced,
    'while the crontab is still fenced — every line commented out, and nothing left to restore it from')
})

// ---------------------------------------------------------------------------
// 5 — THE REPOSITORY WALK, AND WHAT STOPS A SIXTEENTH BODY INHERITING THE HAZARD
//
// The wrapper cannot stop suspending errexit. It must run the body in THIS shell — `CRON_FENCED`,
// `CRON_BACKUP_CREATED` and `CRON_UNFENCE_TEXT` are set inside it and read by the unwind, and a
// subshell would lose every one of them — and it must return the body's status, because callers
// distinguish 75 (lock held), 76 (divergence) and 77 (rejected write). Bash has no idiom that does
// both while leaving errexit armed inside the callee: `cmd || rc=$?`, `if ! cmd`, `cmd; rc=$?`
// under `set +e`, and an ERR trap all suspend it for the same dynamic extent, and the only shape
// that does not — letting errexit kill the shell — discards the status the callers need.
//
// So the suspension stays, and it is made SAFE BY ENUMERATION instead: every crontab write in a
// `*_locked` body goes through one helper, every such call takes its status, and the roster of
// bodies is fixed here. A sixteenth body cannot inherit the hazard silently, because adding one
// fails this test until whoever adds it has read what the failure says.
// ---------------------------------------------------------------------------

type LockedBody = { file: string; name: string; first: number; lines: string[] }

/** Every `*_locked` body in the four shell files, by grammar. */
function lockedBodiesIn(file: string, src: string): LockedBody[] {
  const lines = src.split('\n')
  const found: LockedBody[] = []
  for (let i = 0; i < lines.length; i++) {
    const match = /^([a-z_][a-z0-9_]*_locked)\(\) \{$/.exec(lines[i])
    if (!match) continue
    const end = lines.indexOf('}', i + 1)
    assert.ok(end > i, `${file}: ${match[1]}() must be closed by a \`}\` on its own line`)
    found.push({ file, name: match[1], first: i + 2, lines: lines.slice(i + 1, end) })
  }
  return found
}

/** A line with its comment removed, so the rules below are about code and not about prose. */
const isComment = (line: string) => /^\s*#/.test(line)

/** Lines that reach the crontab client directly instead of going through the one helper. */
const bareCrontabWrites = (body: LockedBody) => body.lines
  .map((line, i) => [body.first + i, line] as [number, string])
  .filter(([, line]) => !isComment(line) && /\bcrontab -u\b/.test(line))

/** Lines that call the helper without taking its status. */
const uncheckedWrites = (body: LockedBody) => body.lines
  .map((line, i) => [body.first + i, line] as [number, string])
  .filter(([, line]) => !isComment(line) && /\bwrite_crontab_for\b/.test(line))
  .filter(([, line]) => !/\|\|\s*(\{|return\b)/.test(line))

const ALL_LOCKED_BODIES = [
  ['scripts/install.sh', INSTALL_SH],
  ['scripts/deploy.sh', DEPLOY_SH],
  ['scripts/update.sh', UPDATE_SH],
  ['scripts/lib/crontab-lock.sh', CRONTAB_LOCK_LIB_SRC],
].flatMap(([file, src]) => lockedBodiesIn(file as string, src as string))

test('[crontab-lock-fence] the roster of bodies the lock wrapper disarms errexit for is FIXED', () => {
  // The wrapper's shape, asserted rather than assumed: if this stops matching, the suspension may
  // be gone and the enumeration below may no longer be the thing keeping these bodies safe.
  // Re-derive it before deleting anything here.
  assert.match(CRONTAB_LOCK_LIB_SRC, /^ +"\$@" \|\| rc=\$\?$/m,
    'with_crontab_lock still runs its body on the LEFT of `||`, so errexit is still suspended '
    + 'for the whole dynamic extent of every body below')

  assert.deepEqual(ALL_LOCKED_BODIES.map((b) => `${b.file}:${b.name}`).sort(), [
    'scripts/deploy.sh:adopt_cron_fence_locked',
    'scripts/deploy.sh:fence_cron_locked',
    'scripts/deploy.sh:restore_cron_from_backup_locked',
    'scripts/deploy.sh:resume_restore_cron_locked',
    'scripts/deploy.sh:unfence_cron_locked',
    'scripts/install.sh:bootstrap_managed_crontab_block_locked',
    'scripts/install.sh:fence_cron_locked',
    'scripts/install.sh:restore_cron_from_backup_locked',
    'scripts/install.sh:resume_restore_cron_locked',
    'scripts/install.sh:unfence_cron_locked',
    'scripts/lib/crontab-lock.sh:migrate_legacy_cron_block_locked',
    'scripts/lib/crontab-lock.sh:rewrite_legacy_cron_block_locked',
    'scripts/update.sh:adopt_cron_fence_locked',
    'scripts/update.sh:fence_cron_locked',
    'scripts/update.sh:restore_cron_from_backup_locked',
    'scripts/update.sh:resume_restore_cron_locked',
    'scripts/update.sh:unfence_cron_locked',
  ], 'a new `*_locked` body runs with errexit suspended for every line in it. Read '
   + '`write_crontab_for` in scripts/lib/crontab-lock.sh before adding it to this list: every '
   + 'command in it whose failure matters must take its own status, and no flag may be set and no '
   + 'backup deleted before the write it depends on is confirmed.')
})

test('[crontab-lock-fence] no `*_locked` body writes the crontab except through the one checked helper', () => {
  const bare = ALL_LOCKED_BODIES.flatMap((b) =>
    bareCrontabWrites(b).map(([n, l]) => `${b.file}:${n} (${b.name}): ${l.trim()}`))
  assert.deepEqual(bare, [],
    'a bare `crontab -u … -` inside a body the wrapper disarms errexit for is a write whose '
    + 'rejection nothing notices')

  const loose = ALL_LOCKED_BODIES.flatMap((b) =>
    uncheckedWrites(b).map(([n, l]) => `${b.file}:${n} (${b.name}): ${l.trim()}`))
  assert.deepEqual(loose, [],
    'write_crontab_for returns non-zero rather than aborting, because errexit is suspended here — '
    + 'so every call must take its status')

  // NOT VACUOUS. The walk reached the files, found the bodies, and found writes in them.
  assert.equal(ALL_LOCKED_BODIES.length, 17)
  const writes = ALL_LOCKED_BODIES.flatMap((b) => b.lines.filter(
    (l) => !isComment(l) && /\bwrite_crontab_for\b/.test(l)))
  // 14: the in-place rewrite of legacy cron job lines is a write too; it lives once in the shared library
  // (rewrite_legacy_cron_block_locked, run under the lock by the installer's bootstrap, update.sh and deploy.sh)
  assert.equal(writes.length, 14,
    'every crontab write in the three entrypoints must be one of these; a count that drifted '
    + 'means a site was added or removed without this test being read')

  // …AND THE RULES CAN FAIL, which is the only thing that makes the two empty lists above mean
  // anything. Both are run against a body that breaks them.
  const planted: LockedBody = {
    file: 'synthetic', name: 'planted_locked', first: 1,
    lines: [
      '  # crontab -u "$APP_USER" -   <- a comment must NOT be flagged',
      '  printf \'%s\\n\' "$x" | crontab -u "$APP_USER" -',
      '  write_crontab_for "$APP_USER" "$x"',
      '  write_crontab_for "$APP_USER" "$y" || return 1',
    ],
  }
  assert.deepEqual(bareCrontabWrites(planted).map(([n]) => n), [2],
    'the bare-write rule must flag the pipeline and must not flag the comment')
  assert.deepEqual(uncheckedWrites(planted).map(([n]) => n), [3],
    'the status rule must flag the unchecked call and must not flag the checked one')
})

// ---------------------------------------------------------------------------
// Codex r30 HIGH — A FAILING `pgrep` IS NOT A PROOF THAT NO DAEMON EXISTS
//
// `require_crontab_command` is the absence proof written last round precisely because a missing
// TOOL is not an absent SCHEDULE. Its own first step — the daemon census — then read every non-zero
// `pgrep` status as "no daemon": `if pgrep -x "${name}"; then …`. With empty spool roots the
// function returned 2 (absence PROVED) on a census that never ran, and all three fence paths
// continued into the database fence and the migration with a cron daemon possibly still firing the
// schedule it had already loaded.
//
// WHAT THESE PIN:
//   1. the status semantics the classification rests on are THIS HOST'S, measured, not the manual's
//   2. LOAD-BEARING. `pgrep` exiting 2 or 3 leaves the absence UNRESOLVED, with a CONTROL that a
//      working `pgrep` still proves it                                (require_crontab_command)
//   3. MUTATION. With the one-bit test restored, a broken `pgrep` proves absence and the fence
//      returns success over a host it never examined
// ---------------------------------------------------------------------------

test('[crontab-lock-fence] the `pgrep` status semantics the census classifies on are the ones this host has', async () => {
  const measured = await sh([
    'sleep 30 &',
    'subject=$!',
    'sleep 0.3',
    'pgrep -x sleep >/dev/null 2>&1; echo "MATCH=$?"',
    'kill "$subject" 2>/dev/null || true',
    'pgrep -x no-such-process-name-xyz >/dev/null 2>&1; echo "NOMATCH=$?"',
    'pgrep --no-such-flag-xyz >/dev/null 2>&1; echo "BADFLAG=$?"',
    "pgrep -x '[' >/dev/null 2>&1; echo \"BADREGEX=$?\"",
    'pgrep -x a b >/dev/null 2>&1; echo "TWOPATTERNS=$?"',
  ].join('\n'))

  assert.match(measured.stdout, /^MATCH=0$/m, measured.stdout)
  assert.match(measured.stdout, /^NOMATCH=1$/m,
    `only status 1 is evidence of absence:\n${measured.stdout}`)
  for (const usage of ['BADFLAG', 'BADREGEX', 'TWOPATTERNS']) {
    assert.match(measured.stdout, new RegExp(`^${usage}=2$`, 'm'),
      `a command line \`pgrep\` could not parse must NOT look like "no match":\n${measured.stdout}`)
  }
  // The whole classification rests on this inequality. If a host ever collapsed them, the census
  // could not be built out of the exit status at all.
  assert.doesNotMatch(measured.stdout, /^(BADFLAG|BADREGEX|TWOPATTERNS)=1$/m,
    'a usage error must be distinguishable from an absence, or this proof cannot be made')
})

/** The no-crontab host, with `pgrep` replaced by one that exits with a chosen status. */
function noCrontabBinWithBrokenPgrep(status: number): string {
  const dir = mkdtempSync(join(FAULT_DIR, `pgrep-${status}-`))
  for (const entry of readdirSync(NO_CRONTAB_BIN)) {
    if (entry !== 'pgrep') symlinkSync(join(NO_CRONTAB_BIN, entry), join(dir, entry))
  }
  writeFileSync(join(dir, 'pgrep'), `#!/bin/sh\necho 'pgrep: broken on this host' >&2\nexit ${status}\n`)
  chmodSync(join(dir, 'pgrep'), 0o755)
  return dir
}

for (const status of [2, 3, 126]) {
  test(`[crontab-lock-fence] a \`pgrep\` exiting ${status} leaves the absence UNRESOLVED, not proved`, async () => {
    const emptySpool = mkdtempSync(join(FAULT_DIR, `spool-pgrep-${status}-`))
    const brokenBin = noCrontabBinWithBrokenPgrep(status)
    const onBrokenPath = (program: string): string => {
      const line = `PATH='${FAULT_BIN}':"$PATH"`
      assert.equal(program.split(line).length - 1, 1, 'the harness must set PATH exactly once')
      return program.replace(line, `PATH='${brokenBin}'`)
    }
    const body = `CRON_SPOOL_ROOTS=('${emptySpool}')\nCRON_DAEMON_NAMES=(cron)\n`
      + `require_crontab_command appuser; echo "RC=$?"\necho "WHY=${'$'}{CRONTAB_COMMAND_REASON}"`

    // PRECONDITION: the shim really is what `pgrep` resolves to, and it really exits as asked.
    const shim = await sh(`PATH='${brokenBin}' pgrep -x cron >/dev/null 2>&1; echo "RC=$?"`)
    assert.match(shim.stdout, new RegExp(`^RC=${status}$`, 'm'), shim.stdout)

    const run = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH, body,
      { functions: [], mutate: onBrokenPath, lib: asRootLib() }))
    assert.match(run.stdout, /^RC=1$/m,
      `a census that did not run must withhold the proof, not grant it:\n${run.stdout}${run.stderr}`)
    assert.match(run.stdout, new RegExp(`WHY=.*exited ${status}`),
      `and it must name the status it could not classify:\n${run.stdout}`)
    assert.match(run.stdout, /WHY=.*census/, run.stdout)

    // CONTROL. The SAME empty spool and the SAME daemon name, with the host's REAL `pgrep`: the
    // proof is given. So the refusal above is a decision about the census, not a helper that
    // refuses everything.
    const working = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
      `CRON_SPOOL_ROOTS=('${emptySpool}')\nCRON_DAEMON_NAMES=(no-such-daemon-xyz)\n`
      + `require_crontab_command appuser; echo "RC=$?"`,
      { functions: [], mutate: withoutCrontabOnPath, lib: asRootLib() }))
    assert.match(working.stdout, /^RC=2$/m,
      `a working census over a cron-less host must still PROVE absence:\n${working.stdout}${working.stderr}`)
  })
}

test('[crontab-lock-fence] MUTATION: the one-bit census reads a broken `pgrep` as an empty host, and the fence walks on', async () => {
  const emptySpool = mkdtempSync(join(FAULT_DIR, 'spool-pgrep-mutation-'))
  const brokenBin = noCrontabBinWithBrokenPgrep(2)
  const onBrokenPath = (program: string): string =>
    program.replace(`PATH='${FAULT_BIN}':"$PATH"`, `PATH='${brokenBin}'`)

  // THE ROUTE, RUN. Only the classification is put back to one bit; everything else is shipped.
  const oneBitLib = libraryWith([[ROOT_GATE, '  if false; then'],
    ['    if [[ "${prc}" -ne 1 ]]; then', '    if false; then']])

  const proved = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    `CRON_SPOOL_ROOTS=('${emptySpool}')\nCRON_DAEMON_NAMES=(cron)\n`
    + `require_crontab_command appuser; echo "RC=$?"`,
    { functions: [], mutate: onBrokenPath, lib: oneBitLib }))
  assert.match(proved.stdout, /^RC=2$/m,
    `THE FINDING: absence is reported as PROVED off a census that never ran:\n${proved.stdout}${proved.stderr}`)

  // …and that answer is load-bearing all the way to the migration: `fence_cron` treats a 2 as
  // "nothing to fence" and returns success without touching the crontab.
  const fence = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    `CRON_SPOOL_ROOTS=('${emptySpool}')\nCRON_DAEMON_NAMES=(cron)\nfence_cron\necho MIGRATION_RAN`,
    { functions: ['fence_cron'], mutate: onBrokenPath, lib: oneBitLib }))
  assert.match(fence.stdout, /MIGRATION_RAN/,
    `THE FINDING: the cutover proceeds past a fence that examined nothing:\n${fence.stdout}${fence.stderr}`)

  // AND THE SHIPPED LIBRARY, asked about the same host, refuses.
  const shipped = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    `CRON_SPOOL_ROOTS=('${emptySpool}')\nCRON_DAEMON_NAMES=(cron)\nfence_cron\necho MIGRATION_RAN`,
    { functions: ['fence_cron'], mutate: onBrokenPath, lib: asRootLib() }))
  assert.equal(shipped.code, 9, `${shipped.stdout}${shipped.stderr}`)
  assert.doesNotMatch(shipped.stdout, /MIGRATION_RAN/,
    `the shipped fence must stop instead:\n${shipped.stdout}${shipped.stderr}`)
  assert.match(shipped.stderr, /NOTHING HAS BEEN MIGRATED/, shipped.stderr)
})

// ---------------------------------------------------------------------------
// Codex r31 CRITICAL — A COMPUTATION THAT COULD NOT BE RUN IS NOT AN ANSWER OF "NOTHING"
//
// The suspended-errexit hazard reached the PLANNER. `plan_crontab_unfence` is invoked by every
// caller as `… || return`, so errexit is suspended for its whole dynamic extent, and it held three
// command substitutions whose statuses nothing took:
//
//     merged="$(crontab_unfence_projection "${live}")"
//     missing="$(crontab_unmanaged_lines_missing_from "${backup}" "${merged}")"
//     [[ "${live}" == "$(crontab_fence_projection "${backup}")" ]]      (inside is_unmoved)
//
// A failing `awk` made all three empty. The empty `missing` was read as "the merge loses nothing",
// `CRON_UNFENCE_TEXT` was set to the empty `merged`, and the caller installed an EMPTY CRONTAB and
// then deleted ${CRON_BACKUP} — the only copy of what it had just erased. It is the same defect as
// round 30's fourteen write sites, in a computation that FEEDS one, and worse in outcome: a failed
// write installs nothing, a failed computation installs an emptiness the writer accepts.
//
// The difficulty, and why an exit status alone is not the fix: "produced no output" is a LEGITIMATE
// answer at both sites. A crontab may genuinely be empty; a subsequence check may genuinely find
// nothing missing. So failure cannot be represented as emptiness — each computation establishes
// success POSITIVELY (a preserved line count; a completion sentinel).
//
// WHAT THESE PIN, and the route each takes:
//   1. LOAD-BEARING. A failed projection REFUSES, leaves the crontab exactly as it is, and keeps
//      the backup — in all three entrypoints
//                 (unfence_cron -> with_crontab_lock -> unfence_cron_locked -> plan_crontab_unfence)
//   2. MUTATION. The pre-fix planner, run under a REAL `set -euo pipefail`, installs an EMPTY
//      crontab and deletes the backup
//   3. LOAD-BEARING, THE OTHER DIRECTION. A genuinely EMPTY crontab still plans correctly, so the
//      fix has not traded one failure for the other               (plan_crontab_unfence)
//   4. LOAD-BEARING. A failed projection over an empty LIVE crontab refuses instead of returning
//      the snapshot, which is the resurrection round 27 removed the lost-lines branch to prevent
//   5. LOAD-BEARING. The subsequence check's completion sentinel: an `awk` that exits 0 without
//      finishing is refused, with a CONTROL that the real one is accepted
//   6. MUTATION. Without the sentinel check, that same silent `awk` merges
//   7. LOAD-BEARING. `require_port_drained` refuses on an uncountable census
//   8. MUTATION. The unchecked count reports the port DRAINED with a listener on it, because bash
//      evaluates the empty string as 0                                     (port_listener_census)
//   9. the repository walk: every command substitution inside an errexit-suspended body is either
//      checked or on a roster with a stated reason                          (repository walk)
// ---------------------------------------------------------------------------

/** A shell function definition that replaces a real tool, injected into the program body. */
const BROKEN_AWK = 'awk(){ return 127; }'
const SILENT_AWK = 'awk(){ return 0; }'

/** The library with the pre-fix, UNCHECKED planner put back — the route, run rather than described. */
const preFixPlannerLib = () => libraryWith([
  [`  CRON_UNMOVED_REASON=""
  if ! run_crontab_projection "the fence projection of the backup" crontab_fence_projection "\${backup}"; then
    CRON_UNMOVED_REASON="\${CRON_COMPUTE_REASON}"
    return "\${CRONTAB_COMPUTE_FAILED}"
  fi
  [[ "\${live}" == "\${CRON_COMPUTE_TEXT}" ]]`,
   `  [[ "\${live}" == "$(crontab_fence_projection "\${backup}")" ]]`],
  [`  crontab_is_unmoved_since_backup "\${backup}" "\${live}" || unmoved=$?
  if [[ "\${unmoved}" -eq "\${CRONTAB_COMPUTE_FAILED}" ]]; then
    CRON_UNFENCE_PLAN="refuse"
    CRON_UNFENCE_REASON="\${CRON_UNMOVED_REASON}"
    return "\${CRONTAB_COMPUTE_FAILED}"
  fi
  if [[ "\${unmoved}" -eq 0 ]]; then`,
   `  if crontab_is_unmoved_since_backup "\${backup}" "\${live}"; then`],
  [`  run_crontab_projection "the unfence projection of the live crontab" crontab_unfence_projection "\${live}" || {
    CRON_UNFENCE_PLAN="refuse"
    CRON_UNFENCE_REASON="\${CRON_COMPUTE_REASON}"
    return "\${CRONTAB_COMPUTE_FAILED}"
  }
  merged="\${CRON_COMPUTE_TEXT}"

  run_crontab_missing_comparison "\${backup}" "\${merged}" || {
    CRON_UNFENCE_PLAN="refuse"
    CRON_UNFENCE_REASON="\${CRON_COMPUTE_REASON}"
    return "\${CRONTAB_COMPUTE_FAILED}"
  }
  missing="\${CRON_COMPUTE_TEXT}"`,
   `  merged="$(crontab_unfence_projection "\${live}")"
  missing="$(crontab_unmanaged_lines_missing_from "\${backup}" "\${merged}")"`],
])

for (const [where, src] of FAULT_ENTRYPOINTS) {
  test(`[crontab-lock-fence] ${where}: a FAILED projection refuses, leaves the crontab as it is, and keeps the backup`, async () => {
    const fenced = await fenceProjectionOf(FAULT_ORIGINAL.replace(/\n$/, ''))
    writeFileSync(FAULT_CRONTAB, fenced)
    writeFileSync(FAULT_BACKUP, FAULT_ORIGINAL)

    const run = await sh(faultProgram(where, src,
      `${BROKEN_AWK}\nCRON_FENCED=true\nunfence_cron\necho UNFENCE_RETURNED`,
      { functions: ['unfence_cron_locked', 'unfence_cron'], mutate: withErrexit }))

    assert.equal(run.code, 9,
      `an uncomputable plan must stop the run rather than install one:\n${run.stdout}${run.stderr}`)
    assert.doesNotMatch(run.stdout, /UNFENCE_RETURNED/, run.stdout)
    assert.match(run.stderr, /could not COMPUTE what to put back/,
      `and it must say the computation failed, not blame an operator write:\n${run.stderr}`)
    assert.match(run.stderr, /This is NOT a divergence/,
      `a divergence sends the operator to compare two crontabs; there is nothing to compare here:\n${run.stderr}`)
    assert.match(run.stderr, /exited 127/,
      `carrying the status of the thing that actually failed:\n${run.stderr}`)

    // THE CRONTAB IS UNTOUCHED. Still fenced, byte for byte — not emptied, not half-restored.
    assert.equal(faultCrontabText(), fenced,
      'THE LOAD-BEARING HALF: a failed computation must install NOTHING')

    // THE BACKUP IS THE LAST COPY, and it survives — which is the difference between a run an
    // operator can recover from by hand and a schedule that no longer exists anywhere.
    assert.ok(existsSync(FAULT_BACKUP), 'the backup must survive a computation that could not be made')
    assert.equal(readFileSync(FAULT_BACKUP, 'utf8'), FAULT_ORIGINAL)

    // …and the body returns the COMPUTATION status, distinct from a divergence and from a
    // rejected write, so the caller can say which of the three happened.
    const observed = await sh(faultProgram(where, src,
      [BROKEN_AWK, 'CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
        'echo "RC=$rc"', 'echo "FENCED=$CRON_FENCED"', 'echo "PLAN=$CRON_UNFENCE_PLAN"'].join('\n'),
      { functions: ['unfence_cron_locked'], mutate: withErrexit }))
    assert.match(observed.stdout, /^RC=78$/m,
      `the body must return CRONTAB_COMPUTE_FAILED, not 76 (diverged) or 77 (write rejected):\n${observed.stdout}${observed.stderr}`)
    assert.match(observed.stdout, /^FENCED=true$/m,
      `CRON_FENCED must not be cleared while the crontab is still fenced:\n${observed.stdout}`)
    assert.match(observed.stdout, /^PLAN=refuse$/m,
      `and no merge plan may be left behind a computation that did not run:\n${observed.stdout}`)
  })
}

test('[crontab-lock-fence] MUTATION: the unchecked planner installs an EMPTY crontab and deletes the backup', async () => {
  const fenced = await fenceProjectionOf(FAULT_ORIGINAL.replace(/\n$/, ''))
  writeFileSync(FAULT_CRONTAB, fenced)
  writeFileSync(FAULT_BACKUP, FAULT_ORIGINAL)

  // THE ROUTE, RUN: the three unchecked substitutions as they stood, under a REAL `set -euo
  // pipefail`, called the way the shipped code calls them — through `with_crontab_lock`, which is
  // what suspends errexit and is the whole reason the missing checks mattered.
  const run = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    [BROKEN_AWK, 'CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"', 'echo "FENCED=$CRON_FENCED"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: withErrexit, lib: preFixPlannerLib() }))

  assert.match(run.stdout, /^RC=0$/m,
    `THE FINDING: a plan nothing could compute returns SUCCESS:\n${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /^PLAN=merge$/m,
    'THE FINDING: and it is classified as a merge, on a comparison that never ran')
  assert.equal(faultCrontabText(), '\n',
    `THE FINDING: the operator's schedule is replaced by an EMPTY crontab:\n${JSON.stringify(faultCrontabText())}`)
  assert.equal(existsSync(FAULT_BACKUP), false,
    'THE IRREVERSIBLE HALF: and the only copy of what was just erased is deleted')

  // THE CONTROL THAT NAMES THE CAUSE, and it names a WIDER one than the write sites did. There,
  // `with_crontab_lock` was the single thing suspending errexit. Here the suspension arrives twice
  // over: the wrapper suspends it for `unfence_cron_locked`, and `unfence_cron_locked` suspends it
  // AGAIN for the planner by calling it as `plan_crontab_unfence … || plan_rc=$?`. That second
  // suspension is the ordinary way a bash caller takes a status, which is why this hazard reached a
  // function nobody thought of as running unprotected. So the control asks the planner directly,
  // with nothing on the left of a `||`, under the same REAL `set -euo pipefail`.
  const preFixLib = preFixPlannerLib()
  const askPlanner = (call: string) => [
    'set -euo pipefail',
    `PATH='${FAULT_BIN}':"$PATH"`,
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    `source '${preFixLib}'`,
    BROKEN_AWK,
    `backup=$(cat <<'B_EOF'\n${FAULT_ORIGINAL.replace(/\n$/, '')}\nB_EOF\n)`,
    `live=$(cat <<'L_EOF'\n${fenced.replace(/\n$/, '')}\nL_EOF\n)`,
    call,
    'echo REACHED_AFTER_THE_PLANNER',
  ].join('\n')

  const bare = await sh(askPlanner('plan_crontab_unfence "$backup" "$live"'))
  assert.notEqual(bare.code, 0,
    `errexit must be armed in this harness, or the mutation above proves nothing:\n${bare.stdout}${bare.stderr}`)
  assert.doesNotMatch(bare.stdout, /REACHED_AFTER_THE_PLANNER/,
    `and the unchecked substitution must abort when nothing is suspending errexit:\n${bare.stdout}`)

  // …AND THE SAME CALL, WRITTEN THE WAY EVERY CALLER WRITES IT, does not abort. This is the
  // finding in one line: taking a function's status is what disarms every check inside it.
  const suspended = await sh(askPlanner('rc=0; plan_crontab_unfence "$backup" "$live" || rc=$?'))
  assert.equal(suspended.code, 0,
    `${suspended.stdout}${suspended.stderr}`)
  assert.match(suspended.stdout, /REACHED_AFTER_THE_PLANNER/,
    `THE FINDING: `
    + `\`|| rc=$?\` at the call site suspends errexit for every line inside the planner:\n${suspended.stdout}`)
})

/** Ask the SHIPPED planner directly, so the two directions below are about the plan itself. */
async function planOf(backup: string, live: string, opts: { inject?: string; lib?: string } = {}) {
  const run = await sh([
    'set -uo pipefail',
    `PATH='${FAULT_BIN}':"$PATH"`,
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    `source '${opts.lib ?? CRONTAB_LOCK_LIB}'`,
    opts.inject ?? '',
    `backup=$(cat <<'B_EOF'\n${backup}\nB_EOF\n)`,
    `live=$(cat <<'L_EOF'\n${live}\nL_EOF\n)`,
    'rc=0; plan_crontab_unfence "$backup" "$live" || rc=$?',
    'echo "RC=$rc"; echo "PLAN=${CRON_UNFENCE_PLAN}"',
    'echo "TEXT<<"; printf \'%s\' "${CRON_UNFENCE_TEXT}"; echo; echo ">>END"',
    'echo "WHY=${CRON_UNFENCE_REASON}"',
  ].join('\n'))
  return run
}

test('[crontab-lock-fence] a GENUINELY EMPTY crontab still plans correctly — the fix trades no failure for the other', async () => {
  // THE OTHER DIRECTION, and the reason a bare exit-status check would not have been enough. An
  // empty answer is LEGITIMATE here: a box may have no crontab at all, and the round-trip through
  // the fence must still be planned rather than refused as a suspected failure.
  const emptyBoth = await planOf('', '')
  assert.match(emptyBoth.stdout, /^RC=0$/m,
    `an empty crontab that nothing wrote must PLAN, not refuse:\n${emptyBoth.stdout}${emptyBoth.stderr}`)
  assert.match(emptyBoth.stdout, /^PLAN=snapshot$/m, emptyBoth.stdout)
  assert.match(emptyBoth.stdout, /TEXT<<\n\n>>END/, `and the plan is to install nothing:\n${emptyBoth.stdout}`)

  // …and an empty backup with a line added while the fence was up still MERGES that line, rather
  // than the empty projection of the backup being mistaken for a failed one.
  const added = await planOf('', '#DEPLOY-FENCE# 0 1 * * * /usr/bin/added')
  assert.match(added.stdout, /^RC=0$/m, `${added.stdout}${added.stderr}`)
  assert.match(added.stdout, /^PLAN=merge$/m, added.stdout)
  assert.match(added.stdout, /TEXT<<\n0 1 \* \* \* \/usr\/bin\/added\n>>END/,
    `the line written while the crontab was fenced must survive:\n${added.stdout}`)

  // THE PROOF THAT THE POSITIVE CHECK IS NOT VACUOUS. The very same empty-crontab case, with the
  // projection broken: it must now REFUSE. If this passed as well, the line-count check would be
  // accepting everything and the two assertions above would prove nothing.
  const broken = await planOf('', '', { inject: BROKEN_AWK })
  assert.match(broken.stdout, /^RC=78$/m,
    `an empty crontab and a BROKEN projection must not look the same:\n${broken.stdout}${broken.stderr}`)
  assert.match(broken.stdout, /^PLAN=refuse$/m, broken.stdout)
})

test('[crontab-lock-fence] a failed projection over an EMPTY live crontab refuses instead of resurrecting the snapshot', async () => {
  // THE WORST READING OF THE OLD CODE. With the status discarded, a failed projection compared the
  // live crontab against the empty string — so a live crontab that was ALSO empty compared EQUAL,
  // the planner said "nothing wrote", and the snapshot went back verbatim. That is the resurrection
  // round 27 deleted the lost-lines branch to prevent: an operator who ran `crontab -e` to stop a
  // job finds it scheduled again, and is told the restore succeeded.
  const backup = '*/5 * * * * /usr/bin/retired-by-the-operator'

  const shipped = await planOf(backup, '', { inject: BROKEN_AWK })
  assert.match(shipped.stdout, /^RC=78$/m,
    `${shipped.stdout}${shipped.stderr}`)
  assert.match(shipped.stdout, /^PLAN=refuse$/m, shipped.stdout)
  assert.doesNotMatch(shipped.stdout, /retired-by-the-operator/,
    `the deleted entry must not appear in anything this run would install:\n${shipped.stdout}`)

  // THE ROUTE, RUN. The same question, of the pre-fix comparison.
  const preFix = await planOf(backup, '', { inject: BROKEN_AWK, lib: preFixPlannerLib() })
  assert.match(preFix.stdout, /^RC=0$/m,
    `THE FINDING: a failed comparison reads as "nothing wrote":\n${preFix.stdout}${preFix.stderr}`)
  assert.match(preFix.stdout, /^PLAN=snapshot$/m, preFix.stdout)
  assert.match(preFix.stdout, /retired-by-the-operator/,
    'THE RESURRECTION: the entry the operator deleted is in the text about to be installed')
})

test('[crontab-lock-fence] the subsequence check proves it FINISHED, so "nothing missing" is not the same as "never ran"', async () => {
  const backup = '*/5 * * * * /usr/bin/operator-job'
  const live = '#DEPLOY-FENCE# */5 * * * * /usr/bin/operator-job\n#DEPLOY-FENCE# 7 * * * * /usr/bin/added'

  // CONTROL. The real check runs, finds nothing missing, and the merge is planned — so the
  // refusals below are about the sentinel and not about the merge being broken outright.
  const control = await planOf(backup, live)
  assert.match(control.stdout, /^PLAN=merge$/m, `${control.stdout}${control.stderr}`)

  // THE PROPERTY. An `awk` that exits 0 having printed NOTHING — a shim, a truncated pipe, a
  // seccomp denial — produces exactly the output that used to mean "the merge loses nothing".
  // Without the sentinel there is no way to tell the two apart; with it, this refuses.
  const silent = await planOf(backup, live, { inject: SILENT_AWK })
  assert.match(silent.stdout, /^RC=78$/m,
    `an awk that exited 0 having done nothing must not read as a clean merge:\n${silent.stdout}${silent.stderr}`)
  assert.match(silent.stdout, /^PLAN=refuse$/m, silent.stdout)

  // ONLY the subsequence check broken, with both projections intact — so this is the sentinel's
  // own property and not the line-count check catching it first.
  const onlyComparison = [
    'real_awk="$(command -v awk)"',
    'awk(){ for a in "$@"; do case "$a" in sentinel=*) return 0 ;; esac; done; "$real_awk" "$@"; }',
  ].join('\n')
  const scoped = await planOf(backup, live, { inject: onlyComparison })
  assert.match(scoped.stdout, /^RC=78$/m,
    `${scoped.stdout}${scoped.stderr}`)
  assert.match(scoped.stdout, /never ran is not a clean bill of health/,
    `and it must name what was not established:\n${scoped.stdout}`)

  // THE ROUTE, RUN: the sentinel check removed, everything else shipped.
  const noSentinelCheck = libraryWith([[
    `  if [[ "\${out}" != "\${CRONTAB_SUBSEQUENCE_SENTINEL}" \\
     && "\${out}" != *$'\\n'"\${CRONTAB_SUBSEQUENCE_SENTINEL}" ]]; then return 1; fi`,
    '  :']])
  const mutated = await planOf(backup, live, { inject: onlyComparison, lib: noSentinelCheck })
  assert.match(mutated.stdout, /^RC=0$/m,
    `THE FINDING: without the sentinel, a check that never ran is a clean bill of health:\n${mutated.stdout}${mutated.stderr}`)
  assert.match(mutated.stdout, /^PLAN=merge$/m,
    'THE FINDING: and the merge is planned on it')
})

test('[crontab-lock-fence] the drain proof refuses an UNCOUNTABLE census, because bash reads an empty count as nought', async () => {
  const census = (mode: string, extra = '', lib = CRONTAB_LOCK_LIB) => sh([
    'set -uo pipefail',
    'die(){ echo "DIE: $*" >&2; exit 9; }',
    'IMS_PORT_DRAIN_WAIT_SECONDS=0',
    `source '${lib}'`,
    'command -v ss >/dev/null 2>&1 || ss(){ :; }',
    mode,
    extra,
    'rc=0; require_port_drained 3000 || rc=$?',
    'echo "RC=$rc"; echo "WHY=${PORT_DRAIN_REASON}"',
  ].join('\n'))

  const LISTENING = `ss(){ printf 'State Recv-Q Send-Q Local:Port Peer\\nLISTEN 0 511 0.0.0.0:3000 0.0.0.0:*\\n'; }`
  const QUIET = `ss(){ printf 'State Recv-Q Send-Q Local:Port Peer\\n'; }`

  // CONTROLS, both directions, so the refusals below are not a function that refuses everything.
  const busy = await census(LISTENING)
  assert.match(busy.stdout, /^RC=1$/m, `a listener must be reported:\n${busy.stdout}${busy.stderr}`)
  assert.match(busy.stdout, /1 socket\(s\) are still listening/, busy.stdout)
  const quiet = await census(QUIET)
  assert.match(quiet.stdout, /^RC=0$/m, `a quiet port must be reported drained:\n${quiet.stdout}${quiet.stderr}`)

  // THE PROPERTY. `ss` ran and answered; the COUNT could not be taken. That must not be drained.
  const uncountable = await census(LISTENING, BROKEN_AWK)
  assert.match(uncountable.stdout, /^RC=1$/m,
    `a census that cannot be counted is not an absent listener:\n${uncountable.stdout}${uncountable.stderr}`)
  assert.match(uncountable.stdout, /could not be computed from a census that DID run/, uncountable.stdout)

  // …and an `awk` that exits 0 with no output, which the exit status alone cannot catch.
  const unparseable = await census(LISTENING, SILENT_AWK)
  assert.match(unparseable.stdout, /^RC=1$/m, `${unparseable.stdout}${unparseable.stderr}`)
  assert.match(unparseable.stdout, /is not a number/, unparseable.stdout)

  // THE ROUTE, RUN: the unchecked count put back. `[[ "" -eq 0 ]]` is TRUE in bash, so the port is
  // reported drained with a listener sitting on it, and the cron fence is taken over a live box.
  const preFix = libraryWith([[
    `  local count rc_count=0
  count="$(awk -v p=":\${port}\\$" '$4 ~ p { n += 1 } END { print n + 0 }' <<< "\${out}")" || rc_count=$?`,
    `  local count rc_count=0
  count="$(printf '%s\\n' "\${out}" | awk -v p=":\${port}\\$" '$4 ~ p { n += 1 } END { print n + 0 }')"`],
    [`  if [[ "\${rc_count}" -ne 0 ]]; then`, `  if false; then`],
    [`  if [[ ! "\${count}" =~ ^[0-9]+$ ]]; then`, `  if false; then`]])
  const drained = await census(LISTENING, BROKEN_AWK, preFix)
  assert.match(drained.stdout, /^RC=0$/m,
    `THE FINDING: the port is reported DRAINED over a census that was never read, with a listener on it:\n${drained.stdout}${drained.stderr}`)
})

// ---------------------------------------------------------------------------
// Codex r32 CRITICAL — THE SENTINEL PROVES `awk` FINISHED, NOT THAT `awk` SAW EVERYTHING
//
// Round 31 gave the subsequence check a COMPLETION SENTINEL, and it was the right idea aimed at
// the wrong endpoint. The sentinel establishes that the computation reached its END block. It
// cannot establish that the computation's INPUT was complete — and both inputs arrived through
// process substitutions, whose producers report to nobody: not to `awk`, which sees a file that
// ended rather than a writer that failed, and not to the shell, which never waits for them.
//
// So a backup-side `printf` that died after part of its output handed `awk` a TRUNCATED backup.
// `awk` compared what it was given, found nothing of it missing, printed the sentinel and exited
// 0 — and every check in this file passed. The merge was approved as lossless, installed, and
// ${CRON_BACKUP} — the only copy of the line it had just dropped — was deleted.
//
// The fix writes both inputs to separately created temporary files, takes each write's status AND
// reads each file back to count it, and only then invokes `awk`. The sentinel stays: it proves a
// different thing, and now both ends are covered.
//
// WHAT THESE PIN, and the route each takes:
//   1. LOAD-BEARING. A producer that DIES AFTER PARTIAL OUTPUT makes the comparison refuse, leaves
//      the crontab exactly as it is, and keeps the backup — in all three entrypoints
//        (unfence_cron -> with_crontab_lock -> unfence_cron_locked -> plan_crontab_unfence
//         -> run_crontab_missing_comparison -> crontab_unmanaged_lines_missing_from
//         -> crontab_publish_comparison_input, the WRITE STATUS)
//   2. LOAD-BEARING. A producer that truncates and reports SUCCESS is refused too
//        (… -> crontab_publish_comparison_input, the BYTE-FOR-BYTE READ-BACK)
//   2b. LOAD-BEARING, and the reason 2 is no longer a COUNT (round 33). A producer that stops
//      INSIDE THE LAST LINE keeps the record count `mapfile -t` would have measured — it discards
//      the delimiters and still counts an unterminated final record — so `a<NL>abcdef` and
//      `a<NL>abc` are both two. The truncated tail then matches a line the candidate really has,
//      awk finds nothing missing, and the merge is approved over a corrupted line whose only
//      complete copy is the backup this then deletes.
//        (… -> crontab_publish_comparison_input, the BYTE-FOR-BYTE READ-BACK, on the last line)
//   3. LOAD-BEARING. A producer that fails having written everything is refused as well, so the
//      status check is not merely the line count in disguise    (the WRITE STATUS, on its own)
//   4. MUTATION. The process-substituted comparison approves the merge over a backup it never read
//      in full, installs it, and deletes the backup
//   5. MUTATION. Each of the two checks removed on its own still loses the line
//   6. LOAD-BEARING, THE OTHER DIRECTION. A genuinely complete comparison still merges
//   7. LOAD-BEARING. Both temporary files are removed on EVERY path, refusals included, and the
//      ledger proves they were created in the first place
// ---------------------------------------------------------------------------

/**
 * A crontab whose second line the merge would drop: the operator's job was deleted while the fence
 * was up, so the candidate cannot match it and the comparison must refuse and NAME it. Truncate
 * the backup before `awk` sees it and that line stops existing as far as the check is concerned.
 */
const TRUNC_BACKUP = '# an operator comment the cutover must put back\n*/5 * * * * /usr/bin/operator-only\n'
const TRUNC_BACKUP_TEXT = TRUNC_BACKUP.replace(/\n$/, '')
const TRUNC_LIVE = '# an operator comment the cutover must put back'

/**
 * A REAL PRODUCER THAT DIES, not an argument that one might. It replaces `printf` — the shipped
 * producer — for the ONE call that writes the backup, matched on the text itself so every other
 * `printf` in the library and the entrypoint is untouched. Three shapes, because the two checks
 * catch different failures:
 *
 *   partial-then-fail   what a killed or ENOSPC producer looks like: some output, non-zero status
 *   partial-then-ok     the short write reported as success — a close(2) error, a producer killed
 *                       between its last write and its exit — which no status can catch
 *   whole-then-fail     everything written, non-zero status, which no line count can catch
 */
type ProducerFault = 'partial-then-fail' | 'partial-then-ok' | 'whole-then-fail'
  | 'mid-last-line-then-ok'
function truncatingProducer(fault: ProducerFault, target = TRUNC_BACKUP_TEXT): string {
  const rc = fault === 'partial-then-ok' || fault === 'mid-last-line-then-ok' ? 0 : 1
  // What the faulty `printf` emits in place of `'%s\\n' "$target"`.
  const emit = {
    // A WHOLE RECORD LOST: everything after the first newline never arrives.
    'partial-then-fail': '    builtin printf \'%s\\n\' "${__TRUNC_TARGET%%$\'\\n\'*}"',
    'partial-then-ok': '    builtin printf \'%s\\n\' "${__TRUNC_TARGET%%$\'\\n\'*}"',
    // EVERYTHING, and then a failure — which no byte comparison can catch, and no count either.
    'whole-then-fail': '    builtin printf \'%s\\n\' "$__TRUNC_TARGET"',
    // ROUND 33'S SHAPE: the write stops one character INSIDE the last line and never emits its
    // newline. `mapfile -t` counts an unterminated final record, so the record count is untouched
    // and only the bytes differ.
    'mid-last-line-then-ok': '    builtin printf \'%s\' "${__TRUNC_TARGET%?}"',
  }[fault]
  return [
    `__TRUNC_TARGET=$(cat <<'TRUNC_EOF'`,
    target,
    'TRUNC_EOF',
    ')',
    'printf(){',
    `  if [ "$1" = '%s\\n' ] && [ "$#" -eq 2 ] && [ "$2" = "$__TRUNC_TARGET" ]; then`,
    emit,
    `    return ${rc}`,
    '  fi',
    '  builtin printf "$@"',
    '}',
  ].join('\n')
}

/** The library with round 31's PROCESS SUBSTITUTIONS put back — the route, run rather than described. */
const preFixComparisonLib = () => libraryWith([
  [`  local backup="$1" candidate="$2" cand_file back_file out rc=0

  # SEPARATELY CREATED, and each creation checked: \`mktemp\` picks a name nothing else holds, so two
  # runs racing each other cannot read one another's inputs. The second failing cleans up the first
  # — there is no path out of this function that leaves either file behind.
  cand_file="$(mktemp "\${TMPDIR:-/tmp}/ims-crontab-cand.XXXXXX" 2>/dev/null)" || return 1
  back_file="$(mktemp "\${TMPDIR:-/tmp}/ims-crontab-back.XXXXXX" 2>/dev/null)" || {
    rm -f "\${cand_file}"
    return 1
  }

  # BEFORE \`awk\` RUNS AT ALL. A failed write is a refusal here and not a discovery afterwards:
  # there is no answer from an incomplete input that this function is willing to hand back, and an
  # answer it does hand back gets a crontab installed and a backup deleted.
  if ! crontab_publish_comparison_input "\${candidate}" "\${cand_file}" \\
     || ! crontab_publish_comparison_input "\${backup}" "\${back_file}"; then
    rm -f "\${cand_file}" "\${back_file}"
    return 1
  fi

  out="$(awk`,
   `  local backup="$1" candidate="$2" out rc=0
  out="$(awk`],
  [`  ' "\${cand_file}" "\${back_file}")" || rc=$?
  # REMOVED ON EVERY PATH FROM HERE ON, including both refusals below, and before any of them can
  # return. A \`trap\` would be the other way to say this, but this file is SOURCED by three
  # entrypoints and an EXIT trap set here would displace theirs.
  rm -f "\${cand_file}" "\${back_file}"`,
   `  ' <(printf '%s\\n' "\${candidate}") <(printf '%s\\n' "\${backup}"))" || rc=$?`],
])

/** Only the write STATUS check removed. */
const noWriteStatusLib = () => libraryWith([[
  `  printf '%s\\n' "\${text}" > "\${path}" || return 1`,
  `  printf '%s\\n' "\${text}" > "\${path}" || :`]])

/**
 * Only the BYTE-FOR-BYTE READ-BACK comparison removed — the `read` that fills it is left in place,
 * so what this mutates is the CHECK and not the mechanism.
 */
const noReadBackLib = () => libraryWith([[
  `  if [[ "\${readback}" != "\${want}" ]]; then return 1; fi`,
  '  :']])

/**
 * The read-back put back the way round 32 wrote it: `mapfile -t` and a RECORD COUNT. Not a check
 * deleted — a check REPLACED by the weaker one that shipped, which is the only mutation that can
 * show what round 33's finding actually bought.
 */
const countingReadBackLib = () => libraryWith([[
  `  want="\${text}"$'\\n'`, '  :'], [
  `  if IFS= read -r -d '' readback < "\${path}"; then return 1; fi
  # EVERY BYTE, INCLUDING THE LAST NEWLINE. A short write that stopped mid-line -- the classic
  # error surfaced only at close(2), or a writer killed part-way -- differs from \${want} here even
  # when it kept the record count, which is the check this replaced.
  if [[ "\${readback}" != "\${want}" ]]; then return 1; fi`,
  `  local -a __rb=() ; local __want __got
  crontab_count_lines "\${text}"
  __want="\${CRON_LINE_COUNT}"
  if [[ -z "\${text}" ]]; then __want=1; fi
  mapfile -t __rb < "\${path}" || return 1
  __got="\${#__rb[@]}"
  if [[ "\${__got}" -ne "\${__want}" ]]; then return 1; fi`]])

/** Put the fixture on disk: a fenced crontab that LOST the operator job, and the backup holding it. */
function seedTruncationFixture(): void {
  writeFileSync(FAULT_CRONTAB, TRUNC_LIVE)
  writeFileSync(FAULT_BACKUP, TRUNC_BACKUP)
}

for (const [where, src] of FAULT_ENTRYPOINTS) {
  test(`[crontab-lock-fence] ${where}: a comparison input that arrived TRUNCATED refuses, leaves the crontab as it is, and keeps the backup`, async () => {
    seedTruncationFixture()

    const run = await sh(faultProgram(where, src,
      `${truncatingProducer('partial-then-fail')}\nCRON_FENCED=true\nunfence_cron\necho UNFENCE_RETURNED`,
      { functions: ['unfence_cron_locked', 'unfence_cron'], mutate: withErrexit }))

    assert.equal(run.code, 9,
      `a comparison made over an input that never arrived in full must stop the run:\n${run.stdout}${run.stderr}`)
    assert.doesNotMatch(run.stdout, /UNFENCE_RETURNED/, run.stdout)
    assert.match(run.stderr, /could not COMPUTE what to put back/,
      `and it must say the computation failed rather than blame an operator write:\n${run.stderr}`)

    // THE LOAD-BEARING HALF. The crontab is exactly as the fence left it — not merged, not emptied.
    assert.equal(faultCrontabText(), TRUNC_LIVE,
      'a comparison that did not see the whole backup must install NOTHING')

    // AND THE BACKUP SURVIVES. It is the only copy of the line the merge would have dropped.
    assert.ok(existsSync(FAULT_BACKUP),
      'the backup must survive a comparison whose input was never whole')
    assert.equal(readFileSync(FAULT_BACKUP, 'utf8'), TRUNC_BACKUP)

    // …and the body returns the COMPUTATION status, distinct from a divergence (76) and a rejected
    // write (77), so the entrypoint prints the recovery that fits.
    const observed = await sh(faultProgram(where, src,
      [truncatingProducer('partial-then-fail'), 'CRON_FENCED=true', 'rc=0',
        'with_crontab_lock unfence_cron_locked || rc=$?',
        'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"', 'echo "FENCED=$CRON_FENCED"'].join('\n'),
      { functions: ['unfence_cron_locked'], mutate: withErrexit }))
    assert.match(observed.stdout, /^RC=78$/m,
      `${observed.stdout}${observed.stderr}`)
    assert.match(observed.stdout, /^PLAN=refuse$/m, observed.stdout)
    assert.match(observed.stdout, /^FENCED=true$/m,
      `the fence flag must not be cleared while the crontab is still fenced:\n${observed.stdout}`)
  })
}

test('[crontab-lock-fence] a producer that TRUNCATES and reports SUCCESS is refused, because a status is not a proof the input was whole', async () => {
  seedTruncationFixture()

  // CONTROL, and the reason this test is not about a function that refuses everything: with the
  // producer intact the comparison RUNS, finds the operator job missing from the candidate, and
  // refuses by NAMING it — a divergence (76), not a failed computation (78).
  const control = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    ['CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"', 'echo "WHY=$CRON_UNFENCE_REASON"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: withErrexit }))
  assert.match(control.stdout, /^RC=76$/m,
    `the comparison must run and find the loss when its input is whole:\n${control.stdout}${control.stderr}`)
  assert.match(control.stdout, /operator-only/,
    `and name the line the merge would drop:\n${control.stdout}`)

  // THE PROPERTY. The producer wrote part of its output and exited 0 — the short write reported as
  // success, which the status cannot catch. The read-back count can, and does.
  for (const fault of ['partial-then-ok', 'whole-then-fail'] as ProducerFault[]) {
    seedTruncationFixture()
    const run = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
      [truncatingProducer(fault), 'CRON_FENCED=true', 'rc=0',
        'with_crontab_lock unfence_cron_locked || rc=$?',
        'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"'].join('\n'),
      { functions: ['unfence_cron_locked'], mutate: withErrexit }))
    assert.match(run.stdout, /^RC=78$/m,
      `a ${fault} producer must not be read as a comparison that ran:\n${run.stdout}${run.stderr}`)
    assert.match(run.stdout, /^PLAN=refuse$/m, run.stdout)
    assert.ok(existsSync(FAULT_BACKUP), `the backup must survive a ${fault} producer`)
    assert.equal(faultCrontabText(), TRUNC_LIVE, `and nothing may be installed after a ${fault} producer`)
  }
})

// ---------------------------------------------------------------------------
// Codex r33 HIGH — A RECORD COUNT ACCEPTS A WRITE THAT STOPPED INSIDE THE LAST LINE
//
// Round 32's read-back counted records with `mapfile -t`. `mapfile -t` discards the newline
// delimiters and still counts an UNTERMINATED final record, so for intended bytes
// `a<NL>abcdef<NL>` a short write of `a<NL>abc` produces the same two elements the whole text
// does — and passed. Every other check in the chain then behaves exactly as designed over the
// corrupted input: the write status is 0 because the producer exited 0, the sentinel prints
// because awk reached its END block, and awk finds nothing of the truncated backup missing from a
// candidate that happens to carry the truncated line. Merge approved as lossless, installed, and
// the only complete copy of that line — the backup — deleted.
//
// THE FIXTURE IS BUILT AROUND THAT LAST STEP, because it is what makes the count check unsafe
// rather than merely imprecise: the live crontab carries the operator job with its LAST CHARACTER
// MISSING, which is exactly what the truncated backup would compare clean against.
// ---------------------------------------------------------------------------

/** The backup's second line with its final character gone — what a write that stopped one byte
 *  short of the end leaves on disk, and what `truncatingProducer('mid-last-line-then-ok')` emits. */
const MIDLINE_TRUNCATED_JOB = '*/5 * * * * /usr/bin/operator-onl'

/** A live crontab whose unfenced projection carries the TRUNCATED job and nothing else new, so a
 *  comparison made over the truncated backup finds nothing missing and plans the merge. */
const MIDLINE_LIVE = '# an operator comment the cutover must put back\n'
  + `#DEPLOY-FENCE# ${MIDLINE_TRUNCATED_JOB}`

function seedMidlineFixture(): void {
  writeFileSync(FAULT_CRONTAB, MIDLINE_LIVE)
  writeFileSync(FAULT_BACKUP, TRUNC_BACKUP)
}

test('[crontab-lock-fence] a producer that stops INSIDE THE LAST LINE is refused, and the record count it preserves is why the read-back compares bytes', async () => {
  const midline = truncatingProducer('mid-last-line-then-ok')

  // (0) THE PRECONDITION THE FINDING RESTS ON, MEASURED RATHER THAN ASSERTED: the fault leaves a
  // file `mapfile -t` counts exactly as it counts the whole text. If this stops being true the
  // rest of this test is about nothing, so it is checked first and it is checked in a real shell.
  const counts = await sh([
    'set -uo pipefail', midline,
    `f="$(mktemp)"`,
    `printf '%s\\n' "$__TRUNC_TARGET" > "$f"`,
    'mapfile -t got < "$f"',
    'mapfile -t whole <<< "$__TRUNC_TARGET"',
    'echo "GOT=${#got[@]} WHOLE=${#whole[@]}"',
    // `builtin printf` DELIBERATELY: the shim above intercepts exactly this call, so asking it
    // for the intended length would return the truncated one and the assertion would be vacuous.
    `echo "BYTES=$(wc -c < "$f") WANT=$(builtin printf '%s\\n' "$__TRUNC_TARGET" | wc -c)"`,
    'rm -f "$f"',
  ].join('\n'))
  assert.match(counts.stdout, /^GOT=2 WHOLE=2$/m,
    `the fault must preserve the record count, or it is not round 33's shape:\n${counts.stdout}${counts.stderr}`)
  assert.match(counts.stdout, /^BYTES=(\d+) WANT=(?!\1$)/m,
    `…and it must nevertheless have written FEWER BYTES:\n${counts.stdout}`)

  // (1) THE CONTROL. With the producer intact the comparison RUNS over this same fixture and
  // refuses by NAMING the loss — a divergence (76), not a failed computation (78). So a 78 below
  // is the read-back talking and not a function that refuses everything.
  seedMidlineFixture()
  const control = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    ['CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"', 'echo "WHY=$CRON_UNFENCE_REASON"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: withErrexit }))
  assert.match(control.stdout, /^RC=76$/m,
    `the whole backup must be seen to diverge from this candidate:\n${control.stdout}${control.stderr}`)
  assert.match(control.stdout, /operator-only/,
    `and the complete job must be the line it names as missing:\n${control.stdout}`)

  // (2) SHIPPED. The same fixture, the producer stopping one byte inside the last line: refused.
  seedMidlineFixture()
  const shipped = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    [midline, 'CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"', 'echo "FENCED=$CRON_FENCED"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: withErrexit }))
  assert.match(shipped.stdout, /^RC=78$/m,
    `a write that stopped inside the last line must be a FAILED COMPUTATION:\n${shipped.stdout}${shipped.stderr}`)
  assert.match(shipped.stdout, /^PLAN=refuse$/m, shipped.stdout)
  assert.match(shipped.stdout, /^FENCED=true$/m,
    `the fence flag must not be cleared while the crontab is still fenced:\n${shipped.stdout}`)
  assert.equal(faultCrontabText(), MIDLINE_LIVE,
    'a comparison whose input lost bytes must install NOTHING')
  assert.equal(readFileSync(FAULT_BACKUP, 'utf8'), TRUNC_BACKUP,
    'and the only complete copy of the operator job must survive')

  // (3) MUTATION, AND THE ROUTE IT RUNS. Round 32's `mapfile -t` record count put back in place of
  // the byte comparison — the check REPLACED by its weaker predecessor rather than deleted — under
  // a real `set -euo pipefail`, through
  //   with_crontab_lock -> unfence_cron_locked -> plan_crontab_unfence
  //     -> run_crontab_missing_comparison -> crontab_unmanaged_lines_missing_from
  //     -> crontab_publish_comparison_input.
  seedMidlineFixture()
  const counted = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    [midline, 'CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: withErrexit, lib: countingReadBackLib() }))
  assert.match(counted.stdout, /^RC=0$/m,
    `THE FINDING: a record count accepts the truncated backup and the run succeeds:\n${counted.stdout}${counted.stderr}`)
  assert.match(counted.stdout, /^PLAN=merge$/m,
    'THE FINDING: and the merge is approved as lossless over bytes that never arrived')
  assert.equal(faultCrontabText(), `# an operator comment the cutover must put back\n${MIDLINE_TRUNCATED_JOB}\n`,
    'THE LOSS: what it installed carries the operator job with its last character missing')
  assert.ok(!existsSync(FAULT_BACKUP),
    'AND THE ONLY COMPLETE COPY IS GONE: the backup holding the whole job was deleted on the strength of it')
})

test('[crontab-lock-fence] MUTATION: the process-substituted comparison merges over a backup it never read, and deletes it', async () => {
  // THE ROUTE, RUN. Round 31's two `<(printf …)` inputs put back, under a REAL `set -euo pipefail`,
  // called the way the shipped code calls them — through `with_crontab_lock`, whose `|| rc=$?` is
  // what suspends errexit. The producer dies after one of the backup's two lines.
  seedTruncationFixture()
  const run = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    [truncatingProducer('partial-then-fail'), 'CRON_FENCED=true', 'rc=0',
      'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"', 'echo "FENCED=$CRON_FENCED"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: withErrexit, lib: preFixComparisonLib() }))

  assert.match(run.stdout, /^RC=0$/m,
    `THE FINDING: a comparison that never saw the whole backup returns SUCCESS:\n${run.stdout}${run.stderr}`)
  assert.match(run.stdout, /^PLAN=merge$/m,
    'THE FINDING: and the merge is approved as lossless')
  assert.doesNotMatch(faultCrontabText(), /operator-only/,
    'THE LOSS: the operator job is gone from the crontab this installed')
  assert.ok(!existsSync(FAULT_BACKUP),
    'AND THE ONLY OTHER COPY IS GONE: the backup holding that line was deleted on the strength of it')
  assert.match(run.stdout, /^FENCED=false$/m, run.stdout)

  // THE READ-BACK COUNT, ON ITS OWN. A producer that truncated and reported SUCCESS is the shape
  // no status can catch, and removing the count alone puts the loss straight back.
  seedTruncationFixture()
  const noCount = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    [truncatingProducer('partial-then-ok'), 'CRON_FENCED=true', 'rc=0',
      'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: withErrexit, lib: noReadBackLib() }))
  assert.match(noCount.stdout, /^PLAN=merge$/m,
    `without the read-back line count the silently truncated input is merged:\n${noCount.stdout}${noCount.stderr}`)
  assert.doesNotMatch(faultCrontabText(), /operator-only/,
    'and the operator job is lost without the read-back line count')
  assert.ok(!existsSync(FAULT_BACKUP), 'and its only other copy is deleted')

  // THE WRITE STATUS, ON ITS OWN, AND WHAT IT IS ACTUALLY FOR. It is NOT a second line count —
  // pair it with a producer whose output was complete and it changes no answer. What it buys is
  // requirement one: a failed write ABORTS THE COMPARISON rather than being discovered after it.
  // Shipped, a `whole-then-fail` producer refuses with 78, having compared nothing. With the check
  // removed, the same producer's failure is invisible and awk runs on its output — a different
  // answer (76) from a comparison that should never have been attempted. Stated this way because
  // "both checks stop the loss" would have been the easy claim and it is not true.
  seedTruncationFixture()
  const noStatus = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
    [truncatingProducer('whole-then-fail'), 'CRON_FENCED=true', 'rc=0',
      'with_crontab_lock unfence_cron_locked || rc=$?',
      'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"'].join('\n'),
    { functions: ['unfence_cron_locked'], mutate: withErrexit, lib: noWriteStatusLib() }))
  assert.match(noStatus.stdout, /^RC=76$/m,
    `THE FINDING: without the write status a producer that FAILED is compared anyway:\n${noStatus.stdout}${noStatus.stderr}`)
})

test('[crontab-lock-fence] a COMPLETE comparison still merges, and both temporary files are removed on every path', async () => {
  const TMP = mkdtempSync(join(HARNESS, 'cmp-tmp-'))
  const LEDGER = join(TMP, 'ledger')

  // EVERY `mktemp` THIS FUNCTION TAKES IS RECORDED, so "the directory is empty afterwards" is a
  // statement about files that existed rather than about a mechanism that never ran. `fail_at`
  // makes the Nth creation fail, which is the one refusal path no producer fault can reach.
  const ledgeredMktemp = (failAt = 0) => [
    `__LEDGER='${LEDGER}'`,
    `__MKTEMP_FAIL_AT=${failAt}`,
    'mktemp(){',
    // SCOPED TO THE COMPARISON'S OWN TWO FILES. read_crontab_for and write_crontab_for each take a
    // temporary file for their diagnostics; ledgering those would make the count below mean
    // something else, and failing one would test a different function's refusal.
    '  case "${1:-}" in',
    '    *ims-crontab-cand.*|*ims-crontab-back.*) ;;',
    '    *) command mktemp "$@"; return $? ;;',
    '  esac',
    // COUNTED FROM THE LEDGER, NOT A VARIABLE. Every one of these calls is inside a command
    // substitution, so it runs in a SUBSHELL and an incremented variable dies with it — the
    // append to the ledger is the only part of it the parent ever sees.
    '  local __p __n',
    '  __n=$(( $(wc -l < "$__LEDGER") + 1 ))',
    '  if [ "$__n" -eq "$__MKTEMP_FAIL_AT" ]; then return 1; fi',
    '  __p="$(command mktemp "$@")" || return 1',
    '  builtin printf \'%s\\n\' "$__p" >> "$__LEDGER"',
    '  builtin printf \'%s\\n\' "$__p"',
    '}',
  ].join('\n')

  // A LIVE CRONTAB THAT MOVED: the backup's own two lines, still fenced, plus one added while the
  // fence was up. Nothing of the backup is missing from it, so a comparison that RUNS plans the
  // merge — which is what makes "and it still merges" a statement about the fix.
  const MERGEABLE_LIVE = '# an operator comment the cutover must put back\n'
    + '#DEPLOY-FENCE# */5 * * * * /usr/bin/operator-only\n'
    + '#DEPLOY-FENCE# 7 * * * * /usr/bin/added-while-fenced'

  const probe = async (label: string, inject: string, opts: { lib?: string; failAt?: number } = {}) => {
    // RESEEDED EVERY TIME: the merge below installs its result and deletes the backup, so a second
    // probe against what it left would be asking a different question.
    writeFileSync(FAULT_CRONTAB, MERGEABLE_LIVE)
    writeFileSync(FAULT_BACKUP, TRUNC_BACKUP)
    writeFileSync(LEDGER, '')
    const run = await sh(faultProgram('scripts/deploy.sh', DEPLOY_SH,
      [`export TMPDIR='${TMP}'`, ledgeredMktemp(opts.failAt ?? 0), inject,
        'CRON_FENCED=true', 'rc=0', 'with_crontab_lock unfence_cron_locked || rc=$?',
        'echo "RC=$rc"', 'echo "PLAN=$CRON_UNFENCE_PLAN"'].join('\n'),
      { functions: ['unfence_cron_locked'], mutate: withErrexit, lib: opts.lib }))
    const handedOut = readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean)
    const survivors = handedOut.filter((p) => existsSync(p))
    return { label, run, handedOut, survivors }
  }

  // (1) THE OTHER DIRECTION: a comparison whose inputs both arrive is merged, exactly as before
  // this round. The fix trades no working case for the failing one.
  const merged = await probe('a complete comparison', '')
  assert.match(merged.run.stdout, /^RC=0$/m,
    `${merged.run.stdout}${merged.run.stderr}`)
  assert.match(merged.run.stdout, /^PLAN=merge$/m, merged.run.stdout)
  assert.match(faultCrontabText(), /operator-only/,
    'and the line the backup holds is in what it installed')

  // NOT VACUOUS: the mechanism really did create two files, and both are gone.
  assert.equal(merged.handedOut.length, 2,
    `the comparison must create two temporary files, not ${merged.handedOut.length}`)
  assert.deepEqual(merged.survivors, [], 'both must be removed on the success path')

  // (2) EVERY REFUSAL PATH, each leaving nothing behind. The two `awk` faults are scoped to the
  // COMPARISON's invocation — a blanket one breaks the projections first, and the run then refuses
  // before this function is ever called, which would test nothing about its cleanup.
  const comparisonAwk = (rc: number) => [
    'real_awk="$(command -v awk)"',
    `awk(){ for a in "$@"; do case "$a" in sentinel=*) return ${rc} ;; esac; done; "$real_awk" "$@"; }`,
  ].join('\n')
  const refusals = [
    await probe('the comparison awk failing', comparisonAwk(127)),
    await probe('the comparison awk silent (no sentinel)', comparisonAwk(0)),
    await probe('a producer that died part-way', truncatingProducer('partial-then-fail')),
    await probe('a producer that truncated silently', truncatingProducer('partial-then-ok')),
  ]
  for (const { label, run, handedOut, survivors } of refusals) {
    assert.match(run.stdout, /^RC=78$/m, `${label} must refuse:\n${run.stdout}${run.stderr}`)
    assert.equal(handedOut.length, 2, `${label}: both files must have been created (${handedOut.length})`)
    assert.deepEqual(survivors, [], `${label}: a refusal must leave no temporary file behind`)
  }

  // (3) THE SECOND CREATION FAILING, which is the one path the first file can outlive.
  const halfCreated = await probe('the second mktemp failing', '', { failAt: 2 })
  assert.match(halfCreated.run.stdout, /^RC=78$/m,
    `${halfCreated.run.stdout}${halfCreated.run.stderr}`)
  assert.equal(halfCreated.handedOut.length, 1,
    'exactly one file must have been handed out before the failure')
  assert.deepEqual(halfCreated.survivors, [],
    'and the one that was created must be removed by the path that could not create the second')

  // (4) THE DIRECTORY ITSELF, which catches anything created by a name this ledger never saw.
  assert.deepEqual(readdirSync(TMP).filter((n) => n !== 'ledger'), [],
    `no temporary file may outlive the comparison: ${readdirSync(TMP).join(', ')}`)
})

// ---------------------------------------------------------------------------
// 10 — THE REPOSITORY WALK, AND WHAT STOPS THE NEXT UNCHECKED SUBSTITUTION
//
// This is the third round in which the same hazard has been found somewhere new: in the wrapper's
// `*_locked` bodies (r30), in the crontab writes inside them (r30), and now in a COMPUTATION that
// feeds one (r31). The roster of bodies in section 5 stopped a sixteenth body inheriting it
// silently. Nothing stopped a sixteenth SUBSTITUTION, which is what this walk is for.
//
// THE RULE, and why it is stated about grammar rather than about intent: a command substitution
// inside a function that some caller invokes as `f … || return` runs with errexit suspended, so
// its failure is silent unless the statement takes the status itself. Every such substitution in
// the crontab/fence subsystem is therefore either CHECKED, or on the roster below with a reason
// that says why its failure is already a refusal. There is no third category, and adding one
// fails this test until whoever adds it has read what the failure says.
// ---------------------------------------------------------------------------

type ShellBody = { file: string; name: string; first: number; lines: string[] }

/** Every top-level function in the four shell files, by grammar. */
function shellBodiesIn(file: string, src: string): ShellBody[] {
  const lines = src.split('\n')
  const found: ShellBody[] = []
  for (let i = 0; i < lines.length; i++) {
    const match = /^([a-z_][a-z0-9_]*)\(\) \{$/.exec(lines[i])
    if (!match) continue
    const end = lines.indexOf('}', i + 1)
    if (end < 0) continue
    found.push({ file, name: match[1], first: i + 2, lines: lines.slice(i + 1, end) })
  }
  return found
}

const SHELL_FILES: Array<[string, string]> = [
  ['scripts/lib/crontab-lock.sh', CRONTAB_LOCK_LIB_SRC],
  ['scripts/deploy.sh', DEPLOY_SH],
  ['scripts/update.sh', UPDATE_SH],
  ['scripts/install.sh', INSTALL_SH],
]
const ALL_SHELL_BODIES = SHELL_FILES.flatMap(([f, src]) => shellBodiesIn(f, src))
const BY_NAME = new Map(ALL_SHELL_BODIES.map((b) => [b.name, b]))

/**
 * The functions that run with errexit SUSPENDED, and everything they reach.
 *
 * The seed is every `*_locked` body — `with_crontab_lock` runs those as `"$@" || rc=$?` — plus
 * every function these files call on the LEFT of `||` or as an `if` condition. It is then closed
 * transitively, because the suspension is dynamic: `plan_crontab_unfence` is not called with `||`
 * by anything except `unfence_cron_locked`, and that is exactly how the CRITICAL got in. Scoped to
 * the crontab/fence subsystem, which is what this file is about.
 */
function errexitSuspendedFunctions(): Set<string> {
  const seed = new Set(ALL_SHELL_BODIES.filter((b) => b.name.endsWith('_locked')).map((b) => b.name))
  for (const [, src] of SHELL_FILES) {
    for (const line of src.split('\n')) {
      if (/^\s*#/.test(line)) continue
      const piped = /^\s*([a-z_][a-z0-9_]*)\b[^|&]*\|\|/.exec(line)
      if (piped && BY_NAME.has(piped[1])) seed.add(piped[1])
      const cond = /^\s*if !?\s*([a-z_][a-z0-9_]*)\b/.exec(line)
      if (cond && BY_NAME.has(cond[1])) seed.add(cond[1])
    }
  }
  const subsystem = /cron|fence|crontab|drain|port_listener|lock/i
  const reached = new Set([...seed].filter((n) => subsystem.test(n)))
  const queue = [...reached]
  while (queue.length) {
    const body = BY_NAME.get(queue.pop()!)!
    for (const line of body.lines) {
      if (/^\s*#/.test(line)) continue
      for (const [, word] of line.matchAll(/\b([a-z_][a-z0-9_]*)\b/g)) {
        if (!BY_NAME.has(word) || reached.has(word)) continue
        reached.add(word)
        queue.push(word)
      }
    }
  }
  return reached
}

/** A statement that opens `"$(` without closing it runs on to the next line. */
const opensSubstitution = (line: string): boolean => {
  const at = line.indexOf('"$(')
  return at >= 0 && !line.slice(at + 3).includes(')"')
}

/** Does this whole statement take the status of what it substituted? */
const takesItsStatus = (statement: string): boolean =>
  /\|\|\s*(return\b|rc=\$\?|\{|die\b|true\b|continue\b|[a-z_][a-z0-9_]*=)/.test(statement)
  || /^\s*if\s+!/.test(statement)

/** Every command substitution in <body> whose statement does NOT take its status. */
function uncheckedSubstitutionsIn(body: ShellBody): string[] {
  const found: string[] = []
  for (let i = 0; i < body.lines.length; i++) {
    if (/^\s*#/.test(body.lines[i])) continue
    let statement = body.lines[i]
    let j = i
    while (j + 1 < body.lines.length && (opensSubstitution(statement) || /\\$/.test(statement))) {
      j += 1
      statement += `\n${body.lines[j]}`
    }
    const flat = statement.replace(/\n\s*/g, ' ')
    // `$((` is arithmetic, not a subprocess, and cannot fail the way a command can.
    if (/\$\(/.test(flat.replace(/\$\(\(/g, 'ARITH')) && !takesItsStatus(flat)) {
      found.push(`${body.file}:${body.name}» ${body.lines[i].trim()}`)
    }
    i = j
  }
  return found
}

/**
 * THE ROSTER. Every command substitution inside an errexit-suspended body that does NOT take its
 * own status, and the reason its failure is already a refusal. A new entry here is a claim that
 * needs proving; the alternative is to check the status, which is nearly always cheaper.
 */
const UNCHECKED_BUT_FAIL_CLOSED: Record<string, string> = {
  // Message text on a path that has ALREADY refused. `missing` is established non-empty above, the
  // plan is `refuse`, nothing will be installed and no backup deleted. A `sed` that failed here
  // costs the operator the indented list, not the crontab.
  'scripts/lib/crontab-lock.sh:plan_crontab_unfence» $(printf \'%s\\n\' "${missing}" | sed \'s/^/    /\')"': 'refusal message; the refusal is already decided',

  // `EUID` is set by bash on every startup, so the `:-` fallback never fires. If it somehow did,
  // an empty value fails the `-ne 0` test as zero and the function proceeds as root — which is the
  // branch this guard exists to allow, and the very next thing it does is a privileged operation
  // that fails on its own if it is not.
  'scripts/lib/crontab-lock.sh:require_crontab_command» if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then': 'EUID is always set by bash; the fallback is unreachable',

  // `dirname` on a path this script composed itself. A failure yields the empty string, and the
  // `mkdir -p ""` that follows fails, and THAT status is taken.
  'scripts/install.sh:publish_durable_file» dir="$(dirname "$target")"': 'an empty result fails the mkdir below, which is checked',
  'scripts/install.sh:publish_durable_dropin» dir="$(dirname "$target")"': 'an empty result fails the mkdir below, which is checked',
  'scripts/install.sh:publish_durable_dropin» parent="$(dirname "$dir")"': 'an empty result fails the mkdir below, which is checked',

  // (The `su -s /bin/bash -c "$(printf '%q ' "$@")"` fallback of install.sh's run_as_user used to be on
  // this roster, because that function was reached from a `|| ...` context. Owner decision C3 moved
  // every `|| ...`-guarded application-account step onto run_as_user_db, which refuses rather than
  // falling back to `su -c`, so the line is no longer in a suspended body and its entry was deleted.)

  // MARKER CONTENT, not marker publication. These compose the text of the cutover marker; the
  // marker is then published through publish_durable_file, which fsyncs and reads it back and
  // whose status IS taken. A `date` that failed leaves a field empty in a file that is diagnostic,
  // and every decision the resume makes is read with env_file_value, which fails closed on a
  // missing field.
  'scripts/install.sh:write_cutover_marker» echo "fenced_at=$(date -Iseconds)"': 'marker text; publication is checked, and readers fail closed on a missing field',
  'scripts/install.sh:write_cutover_marker» echo "phase=$(if ${FENCE_ARMED}; then echo stopping; elif ${CUTOVER_ARMING}; then echo arming; else echo none; fi)"': 'marker text; a shell `if` with no external command',
  'scripts/install.sh:write_cutover_marker» echo "reboot_fence=$(${REBOOT_FENCE_INSTALLED} && echo installed || echo absent)"': 'marker text; a shell boolean with no external command',
  'scripts/install.sh:write_cutover_marker» echo "db_connect_fence=$(db_connect_fence_claim)"': 'marker text; a shell function over shell booleans, no external command',
  'scripts/update.sh:write_fence_marker» echo "fenced_at=$(date -Iseconds)"': 'marker text; publication is checked, and readers fail closed on a missing field',
  'scripts/update.sh:write_fence_marker» echo "phase=$(if $FENCE_ARMED; then echo stopping; elif $CUTOVER_ARMING; then echo arming; else echo none; fi)"': 'marker text; a shell `if` with no external command',
  'scripts/update.sh:write_fence_marker» echo "reboot_fence=$($REBOOT_FENCE_INSTALLED && echo installed || echo absent)"': 'marker text; a shell boolean with no external command',
  'scripts/update.sh:write_fence_marker» echo "db_connect_fence=$(db_connect_fence_claim)"': 'marker text; a shell function over shell booleans, no external command',
  'scripts/update.sh:publish_fence_recovery_record» printf \'recorded_at=%s\\n\' "$(date -Iseconds)"': 'record text; publication is checked, and readers fail closed on a missing field',
}

test('[crontab-lock-fence] every command substitution in an errexit-suspended body is checked, or on the roster with a reason', () => {
  const suspended = errexitSuspendedFunctions()

  // NOT VACUOUS, PART ONE: the walk reached the files, found the bodies, and reached the function
  // the CRITICAL was in — which no caller invokes with `||` directly, and which is therefore only
  // in this set because the closure followed `unfence_cron_locked` into it. If that stops being
  // true the walk has stopped looking where the finding was.
  assert.ok(suspended.size >= 30, `the closure found only ${suspended.size} functions`)
  for (const required of ['plan_crontab_unfence', 'crontab_is_unmoved_since_backup',
    'crontab_unfence_projection', 'crontab_unmanaged_lines_missing_from', 'port_listener_census',
    'crontab_read_says_no_crontab', 'unfence_cron_locked', 'write_crontab_for']) {
    assert.ok(suspended.has(required),
      `${required}() runs with errexit suspended and the walk must reach it`)
  }

  const unchecked = [...suspended].sort()
    .flatMap((name) => uncheckedSubstitutionsIn(BY_NAME.get(name)!))

  // NOT VACUOUS, PART TWO: these bodies do contain substitutions, and most of them ARE checked —
  // so an empty unchecked list below is a property of the code and not of a walk that found nothing.
  const total = [...suspended].reduce((n, name) => n + BY_NAME.get(name)!.lines
    .filter((l) => !/^\s*#/.test(l) && /\$\(/.test(l.replace(/\$\(\(/g, 'A'))).length, 0)
  assert.ok(total >= 50, `the walk found only ${total} substitutions in ${suspended.size} bodies`)
  assert.ok(total - unchecked.length >= 30,
    `only ${total - unchecked.length} of ${total} substitutions came back CHECKED — a rule that `
    + `matches nothing would report every one of them as unchecked, and a rule that matches `
    + `everything would report none, so both directions are pinned here`)

  const surprises = unchecked.filter((entry) => !(entry in UNCHECKED_BUT_FAIL_CLOSED))
  assert.deepEqual(surprises, [],
    'A command substitution inside a function some caller invokes as `f … || return` runs with '
    + 'errexit SUSPENDED — its failure is silent, and an empty result is handed on as if it were '
    + 'an answer. That is the r30 write hazard and the r31 planner CRITICAL, twice over. Take the '
    + 'status (`x="$(…)" || { … return 1; }`), and where an empty result is itself a legitimate '
    + 'answer, establish success positively as run_crontab_projection and the subsequence sentinel '
    + 'do. Only add it to UNCHECKED_BUT_FAIL_CLOSED with a reason that says why its failure is '
    + 'already a refusal.')

  // …and the roster does not outlive what it describes: an entry that no longer matches anything
  // is a reason nobody can check, and it hides the next real one behind stale text.
  assert.deepEqual(Object.keys(UNCHECKED_BUT_FAIL_CLOSED).filter((k) => !unchecked.includes(k)), [],
    'a roster entry that matches no line in the shipped scripts must be deleted')

  // THE SITES THE CRITICAL NAMED CARRY NOTHING AT ALL. Stated separately from the roster, because
  // "the roster is unchanged" would still pass if one of these were quietly added to it.
  for (const name of ['crontab_is_unmoved_since_backup', 'crontab_unfence_projection',
    'crontab_unmanaged_lines_missing_from', 'run_crontab_projection', 'run_crontab_missing_comparison',
    'port_listener_census', 'crontab_read_says_no_crontab', 'prepare_crontab_lock',
    'publish_cron_backup', 'unfence_cron_locked', 'resume_restore_cron_locked',
    'restore_cron_from_backup_locked']) {
    const body = BY_NAME.get(name)
    if (!body) continue
    assert.deepEqual(uncheckedSubstitutionsIn(body), [],
      `${name}() decides what to install or what to delete; no substitution in it may go unchecked`)
  }
})

test('[crontab-lock-fence] the unchecked-substitution rule can FAIL, on every shape this file actually uses', () => {
  // The two empty lists above mean nothing unless the rule that produced them can produce a
  // non-empty one. Run against a body written to break it, one line at a time.
  const planted: ShellBody = {
    file: 'synthetic', name: 'planted', first: 1,
    lines: [
      '  # x="$(awk …)"   <- a comment must NOT be flagged',                    // 1
      '  x="$(awk \'{print}\' <<< "$in")"',                                     // 2  UNCHECKED
      '  y="$(awk \'{print}\' <<< "$in")" || return 1',                         // 3  checked
      '  if ! z="$(ls -A "$d")"; then return 1; fi',                            // 4  checked
      '  n=$(( n + 1 ))',                                                       // 5  arithmetic
      '  [[ "$a" == "$(projection "$b")" ]]',                                   // 6  UNCHECKED (the CRITICAL\'s own shape)
      '  w="$(cat "$f" 2>/dev/null)" || w=""',                                  // 7  checked
      '  multi="$(',                                                            // 8  UNCHECKED, runs on
      '    some_command',
      '  )"',
      '  ok="$(',                                                               // 11 checked, runs on
      '    some_command',
      '  )" || return 1',
      '  plain="no substitution here"',                                         // 14
    ],
  }
  assert.deepEqual(uncheckedSubstitutionsIn(planted), [
    'synthetic:planted» x="$(awk \'{print}\' <<< "$in")"',
    'synthetic:planted» [[ "$a" == "$(projection "$b")" ]]',
    'synthetic:planted» multi="$(',
  ], 'the rule must flag the bare capture, the substitution inside `[[ ]]` — which is exactly how '
   + 'crontab_is_unmoved_since_backup threw its projection\'s status away — and the unchecked '
   + 'multi-line capture, and must flag none of the comment, the checked forms, or the arithmetic')

  // AND THE CLOSURE CAN FAIL TOO: a function reached by nothing is not in it, so the walk above is
  // selecting rather than returning everything it parsed.
  const suspended = errexitSuspendedFunctions()
  assert.ok(!suspended.has('urlencode'),
    'the closure must not sweep in every function in these files, or its scoping means nothing')
  assert.ok(suspended.size < ALL_SHELL_BODIES.length,
    `the closure (${suspended.size}) must be a subset of all ${ALL_SHELL_BODIES.length} bodies`)
})
// ---------------------------------------------------------------------------
// 11 — THE THIRD PRODUCER SHAPE: PROCESS SUBSTITUTION
//
// Section 10 pins every COMMAND substitution in an errexit-suspended body. A command substitution
// has a status; errexit suspension merely throws it away, so "take the status" is a real fix and
// the roster there is for the few where the failure is already a refusal.
//
// A PROCESS SUBSTITUTION HAS NO STATUS TO TAKE. `<(cmd)` forks a producer whose exit is reported
// to nobody: not to the reader, which sees a file that ended rather than a writer that failed; not
// to `$?`, which never carries it; and not to errexit, suspended or otherwise. There is therefore
// no "checked" form of one, and the rule below has no such category. That is why round 31's
// completion sentinel — a check on the CONSUMER — could not see round 32's finding at all.
//
// TWO TIERS, because the consequence differs:
//
//   TIER 1  the crontab/fence subsystem's errexit-suspended closure carries NONE. Not one, not on
//           a roster. These are the functions that decide what crontab to install and whether to
//           delete the only backup of the one they are replacing, and an input nobody can vouch
//           for has no place in that decision. Every one of them can be written as a checked
//           capture into a here-string or a temporary file, and now is.
//   TIER 2  everywhere else in the shipped shell files, each one is on the roster with the reason
//           its producer failing is not a decision made on nothing. A new one fails this test
//           until somebody has written that reason down.
//
// AND THE QUESTION EACH REASON MUST ANSWER IS ABOUT A **PARTIAL** RESULT
// HIGH). Round 32 wrote these reasons against EMPTINESS — "a truncated list can only drop units,
// and an empty one refuses". That is a different claim, and the gap between them cost the deploy
// its unit census: with two units serving this tree, a producer emitting the first and dying
// leaves a NON-EMPTY list that passes the empty-list refusal, and the cutover proceeds having
// stopped one of the two while the other keeps writing across the migration. Every entry below
// was re-read against that question — what does a partial NON-EMPTY result do — and the ones that
// could not answer it are no longer on this roster: they are captured with their status taken.
// A reason that argues only from emptiness is not a reason.
// ---------------------------------------------------------------------------

const DB_FENCE_LIB = 'scripts/lib/db-fence-protected.sh'
const DB_FENCE_LIB_SRC = readFileSync(join(REPO_ROOT, DB_FENCE_LIB), 'utf8')

/** The shipped shell files, including the fence library the three entrypoints source. */
const ALL_SHELL_SOURCES: Array<[string, string]> = [...SHELL_FILES, [DB_FENCE_LIB, DB_FENCE_LIB_SRC]]

/**
 * The physical lines rejoined into the LOGICAL ones bash actually tokenizes
 * MEDIUM).
 *
 * A detector that scans PHYSICAL lines and requires `[<>](` on one of them cannot see a process
 * substitution split across a backslash-newline. Bash removes backslash-newline BEFORE
 * tokenization, so
 *
 *     mapfile -t out < <\
 *     (producer)
 *
 * is one `< <(producer)` and neither physical line matches. Verified under a real shell by the
 * mutation test below, which runs that exact text and counts what the array received. Such a
 * substitution could enter the supposedly substitution-free closure, or evade the roster, while
 * both tests stayed green.
 *
 * AN ODD NUMBER of trailing backslashes escapes the newline; an even number is escaped
 * BACKSLASHES and the line genuinely ends there. A comment is never continued — bash's `#` runs
 * to the newline and a trailing backslash inside one continues nothing (also verified under a
 * real shell) — so a comment must not be allowed to swallow the line after it.
 */
function logicalShellLines(lines: string[]): string[] {
  const out: string[] = []
  let pending: string | null = null
  for (const line of lines) {
    if (pending === null && /^\s*#/.test(line)) { out.push(line); continue }
    const joined: string = pending === null ? line : pending + line
    if ((/\\*$/.exec(joined)![0].length % 2) === 1) { pending = joined.slice(0, -1); continue }
    out.push(joined)
    pending = null
  }
  // A file whose last line ends in a backslash continues into nothing; scan what there is.
  if (pending !== null) out.push(pending)
  return out
}

/**
 * Every process substitution in <lines>. Comments are skipped, and `$(` is not one of these — it
 * is a command substitution, which section 10 owns -- and that needs no exclusion here, because
 * `$(` carries neither redirection character. Excluding a preceding `$` protected nothing and
 * opened a bypass: bash performs `$<(producer)` (the producer forks; only the consuming word is
 * broken), so the shape evaded a detector whose whole claim is that none exists. Runs of
 * whitespace in a reported entry are
 * collapsed to one space, because a logical line rejoined from three physical ones carries the
 * indentation of each.
 */
function processSubstitutionsIn(label: string, lines: string[]): string[] {
  const found: string[] = []
  for (const line of logicalShellLines(lines)) {
    if (/^\s*#/.test(line)) continue
    if (!/[<>]\(/.test(line)) continue
    found.push(`${label}» ${line.trim().replace(/\s+/g, ' ')}`)
  }
  return found
}

/**
 * THE ROSTER, and what each entry is claiming. Every one of these producers can fail, and the
 * reason says what happens when it does — in the same terms the finding was written in: does an
 * incomplete answer get something INSTALLED or DELETED, and does emptiness read as a PASS?
 */
const PROCESS_SUBSTITUTIONS_JUSTIFIED: Record<string, string> = {
  // A PREFILTER FOR A DELETE LOOP, and the loop re-decides every candidate before removing it.
  //
  // PARTIAL, NON-EMPTY: the loop is offered FEWER files. `kept` counts only files that pass the
  // name grammar AND re-hash to the digest their own name claims, and a file is deleted only once
  // `kept` exceeds the retention window — so a short list makes `kept` smaller and deletes FEWER
  // files, never more, and never a file it did not first prove it wrote. A truncation landing
  // mid-path is safer still: `db_ca_generation_digest` rejects anything that is not the prefix
  // plus 64 lowercase hex, so a half-written path is skipped rather than deleted. Nothing
  // downstream reads this directory as a census; the function documents that it never fails the
  // install, and its subject is public certificates.
  'scripts/install.sh» done < <(find "${DB_CA_PUBLISH_DIR}" -maxdepth 1 -type f -name "${DB_CA_GENERATION_PREFIX}*${DB_CA_GENERATION_SUFFIX}" -printf \'%T@ %p\\n\' 2>/dev/null | sort -rn | cut -d\' \' -f2-)':
    'a prefilter for a deletion whose selector is a re-hash: a partial list deletes FEWER files, and a partial path is rejected by the digest grammar before it can name one',

  // EXTRA PROBE CANDIDATES, and INCOMPLETENESS IS ALREADY THIS LIST'S DESIGN. The query carries
  // `LIMIT 8` precisely so a cluster with two hundred databases cannot turn one rotation into four
  // hundred connection attempts — so the list is a best-effort set of endpoints to try and has
  // never been a census of the cluster.
  //
  // PARTIAL, NON-EMPTY: fewer candidates are probed, which is the same answer the LIMIT produces
  // by design on any cluster large enough. The array is SEEDED with `postgres` before the loop
  // runs, so the endpoint the rotation actually needs is present whatever the producer did, and
  // nothing here installs, deletes or records a "checked everything" verdict.
  'scripts/install.sh» done < <(db_connectable_databases_except_app || true)':
    'a best-effort candidate list the query itself caps at 8 and the caller seeds with postgres; a partial list probes fewer endpoints, which is what the cap already does by design',

  // THE POST-MIGRATION VERIFICATION SET — and this is a PREFLIGHT LISTING, not the selection.
  // scripts/run-migration-verifications.mjs rediscovers the files itself after the migration, runs
  // them, and prints its own coverage report; VERIFY_FILES never reaches it. Read the code either
  // side of this line: the array is used for the `info` above and for nothing else.
  //
  // PARTIAL, NON-EMPTY: the operator is shown a shorter list before anything is stopped. What
  // actually runs after the schema moves is unchanged, because a different process enumerates it,
  // and the `|| die` on that process is what makes a verification failure fatal.
  'scripts/deploy.sh» done < <(find "${APP_DIR_REAL}/prisma/migrations" -mindepth 2 -maxdepth 2 -name \'verify.sql\' -type f 2>/dev/null | sort)':
    'a preflight listing printed for the operator; run-migration-verifications.mjs rediscovers and runs the files itself, so a partial list shortens the notice and changes nothing that executes',
}

test('[crontab-lock-fence] the crontab/fence subsystem carries NO process substitution, because nobody can take a producer\'s status', () => {
  const suspended = errexitSuspendedFunctions()

  // NOT VACUOUS, PART ONE: the same closure section 10 uses, reaching the same functions — so a
  // walk that has stopped looking fails here rather than reporting a clean set.
  assert.ok(suspended.size >= 30, `the closure found only ${suspended.size} functions`)
  for (const required of ['crontab_unmanaged_lines_missing_from', 'crontab_publish_comparison_input',
    'plan_crontab_unfence', 'run_crontab_missing_comparison', 'unfence_cron_locked']) {
    assert.ok(suspended.has(required), `${required}() must be inside the walk`)
  }

  const inside = [...suspended].sort()
    .flatMap((name) => processSubstitutionsIn(`${BY_NAME.get(name)!.file}:${name}`, BY_NAME.get(name)!.lines))
  assert.deepEqual(inside, [],
    'A process substitution has NO status anybody can take. Its producer\'s exit reaches neither '
    + 'the reader — which sees a file that ended, not a writer that failed — nor `$?`, nor '
    + 'errexit. So a producer that died after part of its output is indistinguishable here from '
    + 'one that wrote everything, and that is round 32\'s CRITICAL: a TRUNCATED backup compared '
    + 'clean, the merge was approved as lossless, and the only copy of the line it dropped was '
    + 'deleted. These functions decide what crontab to install and whether to delete the backup; '
    + 'they carry none. Write the producer\'s output into a checked capture and feed it with a '
    + 'here-string, or into a temporary file whose write status you take, as '
    + 'crontab_publish_comparison_input does.')
})

test('[crontab-lock-fence] every other process substitution in the shipped shell files is on the roster with a reason', () => {
  const found = ALL_SHELL_SOURCES.flatMap(([file, src]) => processSubstitutionsIn(file, src.split('\n')))

  // NOT VACUOUS, AND NOT BY A COUNT ALONE. Round 33 converted four of the nine entries into
  // checked captures, so a threshold big enough to be meaningful no longer exists — assert
  // instead that the walk actually READ each shipped file, and that it is still finding real
  // sites in them. A walk over four empty strings would satisfy any `found.length >= n`.
  assert.equal(ALL_SHELL_SOURCES.length, 5,
    'the walk must cover the three entrypoints, the crontab library and the fence library')
  for (const [file, src] of ALL_SHELL_SOURCES) {
    assert.ok(src.split('\n').length > 200, `${file} was read as too few lines to be the shipped file`)
  }
  assert.ok(found.length >= 3,
    `the walk found only ${found.length} process substitutions across ${ALL_SHELL_SOURCES.length} files`)

  assert.deepEqual(found.filter((entry) => !(entry in PROCESS_SUBSTITUTIONS_JUSTIFIED)), [],
    'A process substitution\'s producer reports its failure to nobody, so there is no way to check '
    + 'one — only to state why an incomplete answer from it is not a decision made on nothing. Say '
    + 'that here, or capture the producer into a variable whose status you take and feed the '
    + 'reader with a here-string.')

  // …and the roster may not outlive what it describes: a reason nobody can check against a line
  // that no longer exists hides the next real finding behind stale text.
  assert.deepEqual(Object.keys(PROCESS_SUBSTITUTIONS_JUSTIFIED).filter((k) => !found.includes(k)), [],
    'a roster entry that matches no line in the shipped scripts must be deleted')
})

test('[crontab-lock-fence] the process-substitution rule can FAIL, on every shape these files could use', async (t) => {
  // The two empty lists above mean nothing unless the rule that produced them can produce a
  // non-empty one. Run against lines written to break it, one at a time.
  const planted = [
    '  # done < <(producer)          <- a comment must NOT be flagged',                  // 1
    '  while read -r x; do :; done < <(producer)',                                       // 2  FLAGGED
    '  mapfile -t out < <(producer)',                                                    // 3  FLAGGED
    '  diff <(one) <(two) >/dev/null',                                                   // 4  FLAGGED
    '  tee >(consumer) < "$f"',                                                          // 5  FLAGGED
    '  x="$(producer)" || return 1',                                                     // 6  a command substitution, section 10\'s
    '  n=$(( n + 1 ))',                                                                  // 7  arithmetic
    '  while read -r x; do :; done <<< "$captured"',                                      // 8  the fix
    '  awk \'{ print }\' "$a" "$b"',                                                        // 9  the other fix
    // 10-11 SPLIT ACROSS A BACKSLASH-NEWLINE, and FLAGGED as the one logical line bash reads.
    // Neither physical line carries `<(`, which is exactly round 33's MEDIUM.
    '  mapfile -t out < <\\',
    '(split_producer)',
    // 12-13 the same thing continued twice, so the rejoin is not a one-step special case.
    '  diff <\\',
    '(first) <\\',
    '(second) >/dev/null',
    // 15-16 an EVEN number of trailing backslashes is escaped backslashes, NOT a continuation:
    // the line ends, and the `(` below must not be pulled up into it.
    '  printf \'%s\' "a\\\\"',
    '(subshell_not_a_substitution)',
    // 17-18 a COMMENT ending in a backslash continues nothing in bash, so it must not swallow the
    // process substitution on the line after it — that line must be flagged in its own right.
    '  # a trailing backslash inside a comment continues nothing \\',
    '  mapfile -t after_comment < <(producer)',
    // 19-20 PREFIXED WITH `$`. Round 34's MEDIUM: the rule used to exclude a `$` before the
    // redirection character, to keep command substitutions out. That excluded nothing real --
    // `$(` carries neither `<` nor `>` -- while hiding a shape bash genuinely performs. Measured
    // under a real shell below: the producer forks and only the consuming word is broken.
    '  cat $<(producer)',
    '  tee $>(consumer) < "$f"',
  ]
  assert.deepEqual(processSubstitutionsIn('synthetic', planted), [
    'synthetic» while read -r x; do :; done < <(producer)',
    'synthetic» mapfile -t out < <(producer)',
    'synthetic» diff <(one) <(two) >/dev/null',
    'synthetic» tee >(consumer) < "$f"',
    'synthetic» mapfile -t out < <(split_producer)',
    'synthetic» diff <(first) <(second) >/dev/null',
    'synthetic» mapfile -t after_comment < <(producer)',
    'synthetic» cat $<(producer)',
    'synthetic» tee $>(consumer) < "$f"',
  ], 'the rule must flag the read loop, the mapfile, both halves of a two-input compare, the '
   + 'output substitution, and the two SPLIT across backslash-newlines — and must flag none of the '
   + 'comment, the command substitution section 10 owns, the arithmetic, either of the two shapes '
   + 'that replace one, or the subshell below a line ending in ESCAPED backslashes')

  // The `$`-prefixed shape is a real process substitution, not a curiosity: bash performs it and
  // the producer runs. Proved here rather than asserted, so the two entries above are earned.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const probeRoot = mkdtempSync(join(tmpdir(), 'psprobe-'))
  t.after(() => rmSync(probeRoot, { recursive: true, force: true }))
  const marker = join(probeRoot, 'producer-ran')
  // A side effect, not the producer's output: the consuming word is broken, so nothing it WROTE
  // can be observed through the reader. The fork is what matters, and the file proves it.
  execFileSync('bash', ['-c', `cat $<(printf x > ${JSON.stringify(marker)}) 2>/dev/null || true`])
  assert.equal(existsSync(marker), true,
    'bash must actually run the producer of a `$`-prefixed process substitution — if it did not, '
  + 'the detector would have nothing to catch and these two cases would be decoration')

  // AND THE SPLIT FORM IS A PROCESS SUBSTITUTION IN A REAL SHELL, not a shape this test asserts
  // into existence. Bash removes backslash-newline before tokenization; run the exact text the
  // detector was just asked about and count what the array received.
  const split = await sh([
    'set -uo pipefail',
    'mapfile -t out < <\\',
    '(printf \'%s\\n\' one two three)',
    'echo "N=${#out[@]} LAST=${out[2]:-}"',
  ].join('\n'))
  assert.match(split.stdout, /^N=3 LAST=three$/m,
    `the split form must really be a process substitution, or the detector is guarding a shape `
    + `bash does not have:\n${split.stdout}${split.stderr}`)

  // …and the COMMENT half, likewise measured rather than assumed: a trailing backslash in a
  // comment continues nothing, so the line after it is code and the detector must scan it.
  const comment = await sh([
    'set -uo pipefail',
    '# a comment ending in a backslash \\',
    'echo COMMENT_DID_NOT_SWALLOW',
  ].join('\n'))
  assert.match(comment.stdout, /^COMMENT_DID_NOT_SWALLOW$/m,
    `a comment must not continue, or logicalShellLines() would be joining lines bash keeps `
    + `apart:\n${comment.stdout}${comment.stderr}`)

  // AND IT MUST SEE THEM IN THE REAL FILES, not only in a planted array — the same detector, over
  // the shipped text, with a known site in it.
  const real = processSubstitutionsIn('scripts/install.sh', INSTALL_SH.split('\n'))
  assert.ok(real.some((e) => e.includes('db_connectable_databases_except_app')),
    'the detector must find the known site in the shipped installer')

  // AND THE KNOWN SPLIT SITE, which is the whole of round 33's MEDIUM: the CA prune's `find` runs
  // across three physical lines, and no one of them carries both halves of `< <(`. A detector
  // reading physical lines reports it as absent.
  assert.ok(real.some((e) => e.includes('DB_CA_PUBLISH_DIR') && e.includes('cut -d')),
    'the detector must rejoin the CA prune\'s multi-line `find` into the one logical line bash sees')
})

// ---------------------------------------------------------------------------
// 12 — A PARTIAL UNIT CENSUS IS AN OLD WRITER LEFT RUNNING
//
// Section 11's roster excused the deploy's two `SERVICE_UNITS` process substitutions on the
// grounds that "a truncated list can only DROP units, and an empty one refuses the migrating
// deploy before anything is stopped". Both halves are true and together they are not a safety
// argument: they cover EMPTINESS, and a partial list is not empty.
//
// WHERE TWO UNITS SERVE THIS TREE — a stage box running `next dev` alongside the packaged unit is
// exactly that host — a producer that emits the first and dies before the second leaves
// SERVICE_UNITS holding ONE element. That passes the "no unit serves ${APP_DIR_REAL}" refusal.
// The deploy then fences, stops, environment-binds and restarts the unit it found, and the one it
// never saw is still up, still holding connections, and still executing the PREVIOUS release when
// the schema moves under it. The enumeration exists to close that window; a partial census opens
// it while every check the run makes is satisfied.
//
// WHAT THESE PIN, and the route each takes:
//   1. NOT VACUOUS. Two units really are discovered when the census completes
//        (detect_service_units -> the caller's mapfile -> SERVICE_UNITS)
//   2. LOAD-BEARING. A census that emits one of the two and FAILS is refused, and the refusal
//      happens before anything is stopped   (`systemctl list-units` status -> `|| return 1`
//        -> `DETECTED_SERVICE_UNITS="$(…)" || die`)
//   3. LOAD-BEARING. The per-unit `systemctl show` failing is the same hazard one unit at a time,
//      and is refused too   (the inner capture's status)
//   4. MUTATION. Round 32's wiring — the process substitution and the `|| true` — run against the
//      SAME faults: a roster of ONE unit, and a run that proceeds
// ---------------------------------------------------------------------------

const CENSUS_DIR = join(HARNESS, 'census-app')
mkdirSync(CENSUS_DIR, { recursive: true })

/** Round 32's enumeration, verbatim, so the finding is RUN and not described. */
const PRE_FIX_CENSUS = `detect_service_units() {
  command -v systemctl >/dev/null 2>&1 || return 0
  local unit wd
  while read -r unit; do
    [[ -n "$unit" ]] || continue
    wd="$(systemctl show -p WorkingDirectory --value "$unit" 2>/dev/null || true)"
    [[ -n "$wd" && -d "$wd" ]] || continue
    if [[ "$(readlink -f "$wd")" == "$APP_DIR_REAL" ]]; then
      echo "$unit"
    fi
  done < <(systemctl list-units --type=service --all --plain --no-legend --no-pager 2>/dev/null | awk '{print $1}')
}

if [[ -n "\${IMS_SERVICE_UNIT:-}" ]]; then
  mapfile -t SERVICE_UNITS <<<"\${IMS_SERVICE_UNIT}"
else
  mapfile -t SERVICE_UNITS < <(detect_service_units)
fi`

/**
 * The SHIPPED enumeration and the SHIPPED wiring, both lifted out of scripts/deploy.sh by their
 * own text — so this runs what deploys rather than a transcription of it.
 */
function shippedCensus(): string {
  const fn = shellFunctionFrom(DEPLOY_SH, 'detect_service_units', 'scripts/deploy.sh')
  const start = DEPLOY_SH.indexOf('if [[ -n "${IMS_SERVICE_UNIT:-}" ]]; then')
  assert.notEqual(start, -1, 'scripts/deploy.sh must still branch on IMS_SERVICE_UNIT')
  const end = DEPLOY_SH.indexOf('\n# mapfile leaves a single empty element when the input is empty.', start)
  assert.ok(end > start, 'the IMS_SERVICE_UNIT branch must still be followed by the empty-element cleanup')
  const caller = DEPLOY_SH.slice(start, end)
  assert.match(caller, /DETECTED_SERVICE_UNITS="\$\(detect_service_units\)" \|\| die/,
    'the shipped caller must take the census status')
  return `${fn}\n\n${caller}`
}

/**
 * A `systemctl` that reports TWO units serving ${CENSUS_DIR}, with a fault injected into one of
 * the two producers the enumeration depends on.
 *
 *   none            both units listed, both interrogated
 *   census-partial  `list-units` prints the FIRST unit and exits non-zero — a producer that died
 *                   after part of its output, which is the whole finding
 *   show-fails      the census completes; the per-unit `systemctl show` fails for the SECOND unit
 */
type CensusFault = 'none' | 'census-partial' | 'show-fails'
function systemctlShim(fault: CensusFault): string {
  return [
    'systemctl() {',
    '  case "${1:-}" in',
    '    list-units)',
    "      printf '%s\\n' 'ims-one.service loaded active running One'",
    fault === 'census-partial' ? '      return 1' : '      :',
    "      printf '%s\\n' 'ims-two.service loaded active running Two'",
    "      printf '%s\\n' 'unrelated.service loaded active running Other'",
    '      return 0 ;;',
    '    show)',
    '      case "${!#}" in',
    fault === 'show-fails' ? '        ims-two.service) return 1 ;;' : '        __never__) : ;;',
    `        ims-one.service|ims-two.service) printf '%s\\n' '${CENSUS_DIR}'; return 0 ;;`,
    "        *) printf '%s\\n' '/nowhere'; return 0 ;;",
    '      esac ;;',
    '  esac',
    '  return 0',
    '}',
  ].join('\n')
}

async function runCensus(fault: CensusFault, census: string) {
  return sh([
    'set -uo pipefail',
    `APP_DIR_REAL='${CENSUS_DIR}'`,
    'SERVICE_UNITS=()',
    'die(){ echo "DIED: $*" >&2; exit 9; }',
    'IMS_SERVICE_UNIT=""',
    systemctlShim(fault),
    census,
    // The shipped cleanup that follows the branch, so an empty census reads the way it does live.
    'if [[ "${#SERVICE_UNITS[@]}" -eq 1 && -z "${SERVICE_UNITS[0]}" ]]; then SERVICE_UNITS=(); fi',
    'echo "COUNT=${#SERVICE_UNITS[@]}"',
    'echo "UNITS=${SERVICE_UNITS[*]:-none}"',
  ].join('\n'))
}

test('[crontab-lock-fence] a unit census that stopped part-way is REFUSED, rather than deploying against fewer units than the host runs', async () => {
  const shipped = shippedCensus()

  // (1) NOT VACUOUS. The mechanism finds BOTH units when its producers complete — so "one unit"
  // below is a census that lost one, not a shim that only ever offered one.
  const whole = await runCensus('none', shipped)
  assert.match(whole.stdout, /^COUNT=2$/m,
    `both units serving this tree must be discovered:\n${whole.stdout}${whole.stderr}`)
  assert.match(whole.stdout, /^UNITS=ims-one\.service ims-two\.service$/m, whole.stdout)

  // (2) THE PROPERTY. `list-units` emits the first unit and dies. The status is the shell's, the
  // caller takes it, and the run stops — before anything is fenced, stopped or migrated.
  const partial = await runCensus('census-partial', shipped)
  assert.equal(partial.code, 9,
    `a census that stopped part-way must refuse:\n${partial.stdout}${partial.stderr}`)
  assert.match(partial.stderr, /did not complete/, partial.stderr)
  assert.match(partial.stderr, /IMS_SERVICE_UNIT/,
    `and it must name the way past it:\n${partial.stderr}`)
  assert.doesNotMatch(partial.stdout, /^COUNT=/m,
    'nothing after the census may run on a roster this run could not vouch for')

  // (3) THE SAME HAZARD ONE UNIT AT A TIME: a `systemctl show` that fails for the second unit used
  // to drop it silently through `|| true`.
  const showFails = await runCensus('show-fails', shipped)
  assert.equal(showFails.code, 9,
    `a unit whose WorkingDirectory could not be read must refuse, not be dropped:\n${showFails.stdout}${showFails.stderr}`)

  // (4) MUTATION, AND ITS ROUTE. Round 32's process-substituted enumeration and its `|| true`,
  // against the SAME two faults. The producer's exit reaches neither the reader nor `$?`, so the
  // roster comes back NON-EMPTY with one of the two units and every later check is satisfied.
  for (const [fault, why] of [
    ['census-partial', 'the census producer dying after its first unit'],
    ['show-fails', 'the per-unit WorkingDirectory read failing'],
  ] as Array<[CensusFault, string]>) {
    const preFix = await runCensus(fault, PRE_FIX_CENSUS)
    assert.notEqual(preFix.code, 9, `${why}: the pre-fix wiring must NOT refuse:\n${preFix.stderr}`)
    assert.match(preFix.stdout, /^COUNT=1$/m,
      `THE FINDING (${why}): a NON-EMPTY roster of one unit passes the empty-list refusal:\n${preFix.stdout}${preFix.stderr}`)
    assert.match(preFix.stdout, /^UNITS=ims-one\.service$/m,
      `THE LOSS (${why}): ims-two.service is never fenced, stopped or restarted, and writes across the migration`)
  }
})

// ---------------------------------------------------------------------------
// A WRITE THAT EXITS 0 IS NOT A SCHEDULE THAT EXISTS.
//
// `writeCrontab` resolved `{ success: true }` on `code === 0` and nothing read the crontab back, so
// the whole route's evidence that the scheduler was up to date was the exit status of a command.
//
// The suppressed setgid transition is NOT what makes those two facts come apart at the WRITE. A
// unit that cannot reach the spool fails the read `reconcileCrontab` takes first and returns there,
// never reaching `crontab -` at all — so it is the READ guard that case belongs to, and the
// measurement below is what pins THAT. What the confirmation catches is a write accepted over a
// spool holding something else: a writer outside this app's lock, or a `crontab` on PATH that is
// not the client we think it is. Measured on the deployment host, same binary and same user:
//
//   ordinary exec                            `crontab -l` -> exit 0, crontab returned
//   setpriv --no-new-privs                   `crontab -l` -> exit 1, "fopen: Permission denied"
//   setpriv --no-new-privs --groups crontab  `crontab -l` -> exit 0, crontab returned
//
// WHAT THESE PIN, and the route each takes:
//   1. LOAD-BEARING. A `crontab -` that exits 0 and installs nothing is reported as a FAILED
//      reconciliation, naming the scheduler
//                     (backup-schedule.tsx -> saveBackupScheduleSettings -> reconcileCrontab
//                      -> applyCrontabFromSettings -> confirmOtiBlockInstalled)
//   2. MUTATION. The shipped predicate — `code === 0` — evaluated against the SAME shim in the SAME
//      state, showing it answers "success" over a crontab that did not change   (the shim, run raw)
//   3. LOAD-BEARING. A confirmation that cannot resolve is a failure too, not a warning  (same route)
//   4. LOAD-BEARING. The ordinary save still passes the confirmation, so 1 and 3 are decisions
//      rather than a check that refuses everything                                       (same route)
//   5. The unit carries what makes the write possible at all, with NoNewPrivileges intact
//                                                                (deploy/systemd/ims-stage.service)
// ---------------------------------------------------------------------------

async function withWriteMode<T>(mode: string | null, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.OTI_TEST_CRONTAB_WRITE
  if (mode === null) delete process.env.OTI_TEST_CRONTAB_WRITE
  else process.env.OTI_TEST_CRONTAB_WRITE = mode
  try {
    return await fn()
  } finally {
    if (saved === undefined) delete process.env.OTI_TEST_CRONTAB_WRITE
    else process.env.OTI_TEST_CRONTAB_WRITE = saved
  }
}

test('[crontab-write-confirmation] a `crontab -` that exits 0 and installs nothing is reported as a failed reconciliation', async () => {
  writeFileSync(CRONTAB_FILE, `${APP_OPERATOR_LINE}\n`)
  rmSync(JOURNAL, { force: true })
  rmSync(READ_ONCE, { force: true })

  // CONTROL, FIRST. The ordinary write reconciles and the confirmation passes, so the failure below
  // is about the dropped write and not about the fixture or the new check.
  const control = await withWriteMode(null, () => saveBackup(true))
  assert.deepEqual(control, { status: 'saved' },
    `precondition: an ordinary save must still reconcile:\n${JSON.stringify(control)}`)
  assert.ok(backupLineInstalled(), 'precondition: and the managed job is actually scheduled')
  const preserved = crontabText()

  // THE PROPERTY. `crontab -` consumes the whole crontab and exits 0 without installing it.
  const dropped = await withWriteMode('drop', () => saveBackup(false))
  assert.equal(dropped.status, 'post-commit-failed',
    `a write that installed nothing must not report success:\n${JSON.stringify(dropped)}`)
  assert.equal(dropped.status === 'post-commit-failed' && dropped.step, 'scheduler',
    'and the operator must be told it is the SCHEDULER that is behind, which has a named recovery')
  assert.match(dropped.status === 'post-commit-failed' ? dropped.error : '',
    /does not contain the schedule that was just written/,
    `and it must say what was checked, not just that something failed:\n${JSON.stringify(dropped)}`)

  // The write really was invoked and really did exit 0 — otherwise this would be re-testing the
  // non-zero path that was already handled.
  assert.ok(journal().includes('write-end'),
    `the shim must have run to completion, i.e. exited 0:\n${journal().join('\n')}`)
  assert.equal(crontabText(), preserved,
    `and the crontab is untouched, which is the whole point:\n${crontabText()}`)
})

test('[crontab-write-confirmation] MUTATION: the shipped exit-status predicate answers "success" over that same unchanged crontab', async () => {
  // THE ROUTE, RUN. Not a description of the old code: `code === 0` is evaluated here against the
  // same shim in the same state, and the crontab is inspected on either side of it.
  writeFileSync(CRONTAB_FILE, `${APP_OPERATOR_LINE}\n`)
  const before = crontabText()

  const exitCode = await withWriteMode('drop', () => new Promise<number | null>((resolve) => {
    const proc = spawn('crontab', ['-'], { stdio: ['pipe', 'ignore', 'pipe'] })
    proc.on('close', (code) => resolve(code))
    proc.stdin?.write('# --- OTI CRON START ---\n0 1 * * * /usr/bin/managed\n# --- OTI CRON END ---\n')
    proc.stdin?.end()
  }))

  assert.equal(exitCode, 0,
    'THE FINDING: `code === 0` — the predicate the write path used as its ONLY evidence of success '
    + '— is satisfied here')
  assert.equal(crontabText(), before,
    `THE LOSS: and the crontab is byte-for-byte unchanged, with no managed block in it:\n${crontabText()}`)
  assert.ok(!/OTI CRON START/.test(crontabText()), 'the schedule the save reported as applied is absent')

  // …and the shipped confirmation, given the identical state, refuses.
  const { extractOtiBlock } = await crontabSync()
  assert.deepEqual(extractOtiBlock(crontabText()), [],
    'the confirmation reads no managed block back, which is what turns the exit status into a failure')
})

test('[crontab-write-confirmation] a confirmation that cannot resolve is a failure, not a silent success', async () => {
  writeFileSync(CRONTAB_FILE, `${APP_OPERATOR_LINE}\n`)
  rmSync(JOURNAL, { force: true })
  rmSync(READ_ONCE, { force: true })

  // The first read answers (so the splice happens and the write runs), the second one fails.
  const unconfirmed = await withReadMode('ok-then-denied', () => saveBackup(true))
  assert.equal(unconfirmed.status, 'post-commit-failed',
    `an unconfirmable write must not be reported as applied:\n${JSON.stringify(unconfirmed)}`)
  assert.equal(unconfirmed.status === 'post-commit-failed' && unconfirmed.step, 'scheduler',
    'and it is the scheduler that is unconfirmed, which is the step with a recovery')
  assert.match(unconfirmed.status === 'post-commit-failed' ? unconfirmed.error : '',
    /could not be read back to confirm/,
    `and it must distinguish "unconfirmed" from "wrong":\n${JSON.stringify(unconfirmed)}`)

  // The write DID happen — this is the post-write branch, not the pre-write refusal.
  assert.ok(journal().includes('write-start'),
    `the write must have been attempted, or this is the read-refusal test again:\n${journal().join('\n')}`)
  assert.ok(backupLineInstalled(),
    `and the crontab does in fact hold the job — the failure is about not KNOWING that:\n${crontabText()}`)

  // AND THE OTHER DIRECTION, so the check above is a decision rather than a refusal of everything:
  // with both reads answering, the same save reports success.
  rmSync(READ_ONCE, { force: true })
  const ok = await withReadMode(null, () => saveBackup(true))
  assert.deepEqual(ok, { status: 'saved' },
    `a confirmable write must still report success:\n${JSON.stringify(ok)}`)
})

test('[crontab-write-confirmation] the shipped unit grants the cron spool WITHOUT relaxing NoNewPrivileges', async () => {
  const unit = readFileSync(join(REPO_ROOT, 'deploy/systemd/ims-stage.service'), 'utf8')

  // The two directives that make the write possible at all under ProtectSystem=strict.
  assert.match(unit, /^SupplementaryGroups=crontab$/m,
    'the service user must be granted the group /usr/bin/crontab is setgid to')
  assert.match(unit, /^ReadWritePaths=\/var\/spool\/cron\/crontabs$/m,
    'and ProtectSystem=strict makes /var read-only, so the spool needs an explicit exception')

  // AND THE HARDENING IS NOT WHAT WAS TRADED. A supplementary group is granted by systemd before
  // the exec; NoNewPrivileges only forbids privileges GAINED by one. If a later round "fixes" this
  // by turning the sandbox off instead, this fails.
  assert.match(unit, /^NoNewPrivileges=true$/m,
    'NoNewPrivileges must stay on — the group is granted, not gained, so nothing required relaxing it')
  assert.match(unit, /^ProtectSystem=strict$/m, 'and the filesystem stays read-only by default')

  // The e2e unit must NOT have been given the same grant: it runs the full-chain suite against the
  // real host's crontab, so a scheduler save there failing is the wanted behaviour.
  const e2e = readFileSync(join(REPO_ROOT, 'deploy/systemd/ims-e2e-dev.service'), 'utf8')
  assert.doesNotMatch(e2e, /^SupplementaryGroups=crontab$/m,
    'the e2e unit must not be able to rewrite the host crontab')
  assert.match(e2e, CRON_SPOOL_NOT_GRANTED_MARKER,
    'and the omission must be recorded as deliberate, or someone will copy the stage unit over it')
})

test('[crontab-write-confirmation] every unit this repo ships that hardens with NoNewPrivileges has DECIDED about the cron spool', async () => {
  // THE REGRESSION THIS EXISTS FOR. The defect is not a bug in a line of code — it is a unit that
  // gained a hardening directive without anybody working out that the directive silently disarms
  // `/usr/bin/crontab`'s setgid bit. There is more than one unit source here, and the one the
  // installer WRITES is not a file anybody reviews as a unit, so the rule is applied to the text
  // that becomes a unit rather than to the files under deploy/systemd.
  const sources = new Map<string, string>()
  for (const name of readdirSync(join(REPO_ROOT, 'deploy/systemd'))) {
    if (name.endsWith('.service')) {
      sources.set(`deploy/systemd/${name}`, readFileSync(join(REPO_ROOT, 'deploy/systemd', name), 'utf8'))
    }
  }
  // The installer's heredoc, extracted rather than described.
  const installer = readFileSync(join(REPO_ROOT, 'scripts/install.sh'), 'utf8')
  const open = installer.indexOf('cat > "/etc/systemd/system/${APP_NAME}.service" <<EOF')
  assert.ok(open > 0, 'the installer must still write a unit through that heredoc, or this walk is aimed at nothing')
  const bodyStart = installer.indexOf('\n', open) + 1
  const bodyEnd = installer.indexOf('\nEOF\n', bodyStart)
  assert.ok(bodyEnd > bodyStart, 'the installer heredoc must terminate')
  sources.set('scripts/install.sh (generated unit)', installer.slice(bodyStart, bodyEnd))

  // THE WALK MUST HAVE REACHED THE UNITS. Without this the loop below is satisfied by an empty map.
  assert.ok(sources.size >= 4, `expected the three shipped units plus the installer's, saw ${sources.size}`)
  assert.ok([...sources.values()].every((t) => /^\[Service\]$/m.test(t)),
    'every source collected must actually be a unit body')

  const offenders: string[] = []
  const contradictory: string[] = []
  for (const [name, text] of sources) {
    // Only units that BOTH run as a non-root user and set NoNewPrivileges can be bitten: root owns
    // the spool outright, and without NoNewPrivileges the setgid bit does its job.
    const nonRoot = /^User=(?!root$)\S+/m.test(text)
    if (!nonRoot || !/^NoNewPrivileges=(true|yes|1)$/m.test(text)) continue
    const grants = /^SupplementaryGroups=.*\bcrontab\b/m.test(text)
    const decided = CRON_SPOOL_NOT_GRANTED_MARKER.test(text)
    // A unit cannot both grant the spool and record that it does not.
    if (grants && decided) contradictory.push(name)
    if (!grants && !decided) offenders.push(name)
  }
  assert.deepEqual(offenders, [],
    'these units run the app as a non-root user under NoNewPrivileges=true, which makes the kernel '
    + 'ignore the setgid bit on /usr/bin/crontab, so the in-app Scheduler cannot read or write the '
    + 'crontab under them. Either grant SupplementaryGroups=crontab (plus ReadWritePaths for the '
    + 'spool if ProtectSystem is strict), or record the decision not to with a `# cron-spool: not granted` comment in the '
    + `unit — do not leave it undecided:\n${offenders.join('\n')}`)

  assert.deepEqual(contradictory, [],
    `these units both grant SupplementaryGroups=crontab and carry the cron-spool: not granted marker:\n${contradictory.join('\n')}`)

  // AND THE RULE IS NOT VACUOUS: it must actually have examined units, and at least one of them
  // must be in scope, or an empty `offenders` proves nothing.
  const inScope = [...sources.values()].filter((t) =>
    /^User=(?!root$)\S+/m.test(t) && /^NoNewPrivileges=(true|yes|1)$/m.test(t))
  assert.ok(inScope.length >= 2,
    `at least two shipped units must be in scope for this rule, saw ${inScope.length}`)
})
