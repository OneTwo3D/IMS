/**
 * EVERY UNIT TEST PROCESS GETS ITS OWN THROWAWAY /tmp, AND MUST LEAVE IT EMPTY (o3d-tmpleak).
 *
 * WHAT WENT WRONG. `tests/scripts/` accumulated ~18,000 directories under /tmp over six days,
 * because a harness that forgot to clean up produced no signal at all — the directories simply
 * piled up until somebody noticed the disk.
 *
 * WHAT THIS IS NOT. The first attempt at this was a static rule: `mkdtemp` may appear in one
 * helper and nowhere else in `tests/scripts/`. Measured against the tree as it now stands, that
 * rule would rewrite all 140 raw `mkdtemp` call sites in this directory's harnesses — 139 of
 * which already clean up correctly — in order to reach the 1 that does not. A rule whose output is 99% false alarm is a rule somebody deletes the first
 * week, and it is also the wrong shape: `mkdtemp` is not the defect. A SURVIVING DIRECTORY is the
 * defect, and a static reader cannot see one — the cleanup may be in a `finally` twelve lines
 * down, on an `after` hook, on a parent directory, or (the real leak) absent because the value
 * escapes the function that made it. Any static approximation of "is this one paired with a
 * removal?" is a proximity rule, and a proximity rule in a file with 81 `rmSync` calls passes
 * vacuously for all 68 of its creations.
 *
 * SO THIS MEASURES INSTEAD OF READING. Loaded with `--import` from `npm run test:unit`, it runs
 * once in every test process — Node's test runner passes `--import` down to the child it spawns
 * per test file, so each file is observed separately and cannot be blamed for its neighbour.
 *
 *   • On import, before any test code runs: create a private directory and point `TMPDIR` at it.
 *     `os.tmpdir()` re-reads the environment on every call, so from here on EVERY temporary path
 *     this process computes — `mkdtemp`, `mkdtempSync`, a bare `mkdirSync(join(tmpdir(), …))`, a
 *     library's own scratch file, a child process that inherits the environment — lands inside it.
 *     That is strictly more than the static rule covered, which only ever saw `mkdtemp`.
 *   • And every child process launched with a REPLACEMENT environment gets it too, INCLUDING one
 *     handed a TMPDIR that points somewhere else — see `redirect` and `contained` below.
 *   • On exit, strictly after every other 'exit' listener has run — and whether those listeners
 *     returned or threw: whatever is still in there did not get cleaned up. Report it, remove it,
 *     and fail the process. Node's test runner reports a file whose child exits non-zero as a
 *     failure and names the file, so the report arrives attached to the harness that produced it.
 *     "After every other listener" is load-bearing and is why `process.emit` is wrapped rather
 *     than a listener added; "or threw" is why the sweep is in a `finally` — see `settle` below.
 *
 * IT REMOVES WHAT IT FINDS, which matters more than the exit code: even a run whose failure is
 * ignored cannot leave a second directory behind, so the accumulation that started this is not
 * reachable again regardless of whether anyone acts on the signal. That promise is only worth
 * having if it cannot quietly lapse, so NO FILESYSTEM ERROR IS SWALLOWED: only ENOENT counts as
 * "already removed", and anything else is repaired-and-retried where ownership allows, then named
 * and failed. See `settle`.
 *
 * AND IT NEVER WRITES OUTSIDE ITS OWN ROOT. The repair below re-permissions directories through
 * PINNED DESCRIPTORS, never through pathnames — a pathname is a lookup, not a file, and a lookup
 * repeated after a type check can land somewhere else. See `pin`.
 *
 * WHAT IT DOES NOT COVER, stated plainly: a process killed with SIGKILL (nothing in userland
 * survives that, and it is not what happened); a harness that writes to a hard-coded `/tmp/...`
 * rather than to `tmpdir()`; and any invocation of the tests that does not go through
 * `npm run test:unit`. `tests/scripts/temp-dir-sentinel.test.ts` asserts that wiring is present in
 * package.json, and proves against real child processes that a leak fails, that a leak from a
 * replacement environment fails, that a child pointed at an EXTERNAL TMPDIR cannot escape, that a
 * throwing exit listener does not skip the sweep, that a symlink swapped in under the repair is
 * not followed, that an unreadable root fails, and that a clean run does not.
 */
import { chmodSync, closeSync, constants, lstatSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * Created by the toolchain rather than by a harness, and therefore not a leak to report. Kept as
 * exact names rather than a pattern so that it cannot quietly grow into a way to hide one: tsx
 * writes `tsx-cache-<uid>` for its transpile output (`tsx-<uid>` before tsx 4.23, and for its IPC
 * pipe) and Node writes `node-compile-cache`, all lazily, so they can appear after TMPDIR has been
 * redirected. Anything else is the harness's.
 */
const TOOLCHAIN = /^(?:tsx-\d+|tsx-cache-\d+|node-compile-cache)$/

// ---------------------------------------------------------------------------
// A PATHNAME IS A LOOKUP, NOT A FILE
// ---------------------------------------------------------------------------

/**
 * WHY EVERY PERMISSION CHANGE BELOW GOES THROUGH A DESCRIPTOR (Codex MEDIUM).
 *
 * The repair used to read `if (entry.isDirectory()) chmodSync(join(path, entry.name), 0o700)`.
 * The type check and the change are two separate path lookups, so the claim "this never follows a
 * link out of the tree" was true of the check and false of the operation: anything that can write
 * in the directory — a child of a harness that is still shutting down, or another process, and
 * this root is deliberately 1777 — can replace a reported directory with a symlink in between, and
 * `chmodSync` then follows it and sets some unrelated same-uid target to 0700. The tests run as
 * whoever runs them, which in CI is root.
 *
 * So nothing here chmods a pathname it has type-checked. `pin` OPENS the directory with
 * `O_DIRECTORY | O_NOFOLLOW`, which is itself the type check — a symlink fails with ENOTDIR and a
 * non-directory with ENOTDIR, so there is no window between deciding and doing. `setMode` then
 * changes THE INODE THAT DESCRIPTOR HOLDS, and `loosen` descends by opening each child THROUGH the
 * parent's descriptor, so a name swapped anywhere above cannot redirect the walk either. Verified
 * against a live swap: with the directory renamed away and a symlink put in its place, the mode
 * lands on the renamed original and the symlink's target is untouched.
 *
 * `O_PATH` is what makes it work on the case this exists for: a 0-mode directory cannot be opened
 * for reading even by its owner, but `O_PATH` opens it for metadata alone, which is exactly the
 * right to chmod it. Node does not export the constant, and it — like `/proc/self/fd`, which is
 * how a descriptor is used as a directory here — is Linux's. On anything else `pin` simply fails,
 * the repair does nothing, and the removal that follows fails and is REPORTED rather than assumed.
 */
const O_PATH = 0o010000000
const PIN = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW

/** The directory `at` names, held open — or null if it is not one, or is a link, or is gone. */
const pin = (at: string): number | null => {
  try {
    return openSync(at, PIN)
  } catch {
    return null
  }
}

/** The path that reaches a pinned descriptor's inode directly, with no name resolved on the way. */
const held = (fd: number): string => `/proc/self/fd/${fd}`

const setMode = (fd: number, mode: number): void => {
  try {
    chmodSync(held(fd), mode)
  } catch {
    // Not ours to repair. The caller's next attempt fails for real and is reported.
  }
}

/** One directory's mode, changed without ever resolving its name a second time. */
const setModeAt = (at: string, mode: number): void => {
  const fd = pin(at)
  if (fd === null) return
  try {
    setMode(fd, mode)
  } finally {
    closeSync(fd)
  }
}

// Tells tests/scripts/real-postgres-cluster.ts it is running under a test process, where its exit/signal backstop applies.
;(globalThis as unknown as Record<symbol, boolean>)[Symbol.for('ims.test.sentinel')] = true

const own = mkdtempSync(join(tmpdir(), 'ims-unit-'))

/**
 * `/tmp` IS 1777, AND HARNESSES DEPEND ON THAT. `mkdtemp` creates 0700, which silently changes
 * what the tests can observe: install-password-probe-discrimination asserts that a published CA
 * is "readable by every uid on this host", and under a 0700 ancestor that is false for a reason
 * that has nothing to do with the code under test. Five of its assertions failed the first time
 * this ran. Mirroring /tmp's mode exactly is what keeps the sentinel an observer.
 */
setModeAt(own, 0o1777)

// Remember where scratch material (throwaway clusters, trusted report dirs) must go: the private dir above is not a trusted ancestor. See tests/helpers/scratch-root.ts.
// Recorded ONCE, by the outermost process: a worker (or a child a test spawns) inherits TMPDIR pointing at its parent's private directory and must not record THAT as the original.
process.env.IMS_TEST_ORIGINAL_TMPDIR ??= tmpdir()
// Every private directory in the chain (colon separated), so scratchRoot() never picks one as a root.
process.env.IMS_TEST_PRIVATE_TMPDIRS = [process.env.IMS_TEST_PRIVATE_TMPDIRS, own].filter(Boolean).join(':')
process.env.TMPDIR = own

// ---------------------------------------------------------------------------
// A CHILD WITH A REPLACEMENT ENVIRONMENT GETS THE PRIVATE /tmp TOO
// ---------------------------------------------------------------------------

/**
 * Does `value` name a real directory beneath `own`, reached without traversing a single symlink?
 *
 * Lexical containment alone would be worthless: `own/link` is lexically inside and physically
 * wherever the link points. So every segment from `own` downwards is `lstat`ed, and a segment that
 * is a symlink, a file, or absent makes the answer no. A path that cannot be PROVEN contained is
 * treated as outside, which is the direction that fails closed.
 */
const contained = (value: string): boolean => {
  if (!isAbsolute(value)) return false
  const inside = relative(own, resolve(value))
  if (inside === '') return true
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return false
  let walked = own
  for (const segment of inside.split(sep)) {
    walked = join(walked, segment)
    try {
      if (!lstatSync(walked).isDirectory()) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * REDIRECTING `process.env` ALONE LEAVES A HOLE THE SIZE OF THIS DIRECTORY (Codex MEDIUM).
 *
 * A child that inherits the environment inherits TMPDIR and is covered by the paragraphs above.
 * A child launched with a REPLACEMENT `env` — `{ PATH: … }` — inherits nothing, so `os.tmpdir()`
 * inside it, and `mktemp` inside a shell it runs, resolve to the SYSTEM /tmp, outside `own`.
 * Nothing that child abandons is ever seen or removed. That is not hypothetical here: these
 * harnesses construct child environments constantly, and MEASURED ACROSS `tests/` there are 53
 * spawn-family call sites passing an explicit `env`, of which 7 (all in deploy-order, all running
 * a shell wrapper under a hand-built `{ PATH: … }`) reach no TMPDIR at all today.
 *
 * SEVEN EDITS WOULD BE THE WRONG FIX, for the same reason the static `mkdtemp` ban was: it is a
 * count of today's tree, not a property of it. The other 46 sites reach TMPDIR only incidentally,
 * because they happen to spread `process.env`; any one of them becomes the eighth escape the day
 * somebody trims an environment down. So the redirect is applied where the environment is
 * ASSEMBLED — once, in the one place every child goes through.
 *
 * AND "IT ALREADY HAS A TMPDIR" IS NOT A REASON TO LEAVE IT ALONE (Codex MEDIUM). The previous
 * version exempted any nonempty value, which exempted `/tmp` — i.e. exempted precisely the escape
 * the redirect exists to close, by writing it out explicitly. What earns the exemption is not that
 * a TMPDIR was set but that it is CONTAINED: `tests/scripts/fence-digest-and-first-install.test.ts`
 * points its children at `<root>/tmp` and then asserts that nothing under `<root>` changed, and
 * because that root is itself made with `mkdtemp(tmpdir())` it is already inside `own`. So the
 * containment test leaves that harness exactly as it was — no redirect, its own root still the one
 * its assertions measure — while an external path is redirected into `own`, where a leak is seen,
 * reported and removed instead of vanishing. Redirect rather than register-and-sweep: the only
 * deliberate TMPDIR in this tree is already contained, so nothing needs a second root swept, and
 * an alternate root registered from a child's environment would be one more place to fail open.
 */
const redirect = (argument: unknown): unknown => {
  if (argument === null || typeof argument !== 'object' || Array.isArray(argument)) return argument
  const options = argument as { env?: unknown }
  const supplied = options.env
  // No `env` at all means the child inherits ours, which already points at `own`.
  if (supplied === null || typeof supplied !== 'object') return argument
  const environment = supplied as NodeJS.ProcessEnv
  const wanted = environment.TMPDIR
  if (typeof wanted === 'string' && wanted !== '' && contained(wanted)) return argument
  // A COPY, never a mutation: the caller's object may be reused, asserted on, or frozen.
  return { ...options, env: { ...environment, TMPDIR: own } }
}

type Spawner = (...args: unknown[]) => unknown

/**
 * `util.promisify`'s opt-out, which `execFile` carries and three harnesses use. Wrapping the
 * function without carrying this forward would silently downgrade `promisify(execFile)` to the
 * generic callback contract — one resolved value instead of `{ stdout, stderr }` — so the custom
 * implementation is wrapped in its turn rather than dropped or passed through unredirected.
 */
const PROMISIFY_CUSTOM = Symbol.for('nodejs.util.promisify.custom')

/**
 * The REAL module object, not the ES namespace: under this toolchain `import * as` yields a copy,
 * and assigning to a copy patches nothing. Every consumer — a transpiled `import { spawnSync }`,
 * a true-ESM named import, `require()` — reads through the object this hands back.
 */
const childProcess = createRequire(`${process.cwd()}/`)('node:child_process') as Record<string, Spawner>

for (const name of ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync']) {
  const original = childProcess[name]
  if (typeof original !== 'function') continue

  const redirected = function redirectedSpawn(this: unknown, ...args: unknown[]) {
    return original.apply(this, args.map(redirect))
  } as Spawner & Record<symbol, unknown>

  const promisified = (original as unknown as Record<symbol, unknown>)[PROMISIFY_CUSTOM]
  if (typeof promisified === 'function') {
    redirected[PROMISIFY_CUSTOM] = function redirectedPromise(this: unknown, ...args: unknown[]) {
      return (promisified as Spawner).apply(this, args.map(redirect))
    }
  }

  childProcess[name] = redirected
}

// ---------------------------------------------------------------------------
// WHAT IS LEFT WHEN THE PROCESS IS GENUINELY FINISHED
// ---------------------------------------------------------------------------

/** How many repair-and-retry rounds a permission problem gets before it is called unrecoverable. */
const REPAIRS = 3

/**
 * How far down the repair walks. Each level holds a descriptor open while it recurses, so this is
 * also the ceiling on descriptors in flight. A tree deeper than this is not repaired, and the
 * removal that follows then fails and is REPORTED — the fail-closed direction, as everywhere else.
 */
const DEPTH = 64

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

const describe = (error: unknown): string => {
  const failure = error as NodeJS.ErrnoException | null
  return failure?.code !== undefined ? `${failure.code} (${failure.message})` : String(error)
}

/**
 * Make the tree readable and writable again as far as this uid is allowed to.
 *
 * A harness that chmods a scratch directory — several here do, because file modes are the thing
 * under test — can leave a descendant that `readdirSync` and `rmSync` cannot traverse. Where the
 * entry is ours, restoring the mode is enough. Where it is not (a file left by a child running as
 * another uid), the chmod fails, this ignores it, and the caller's next attempt fails for real and
 * reports the root — which is the point: the failure becomes visible instead of vanishing.
 *
 * THERE IS NO TYPE CHECK HERE, because `pin` is one: a name that is not a directory, or is a
 * symlink to one, cannot be opened with `O_DIRECTORY | O_NOFOLLOW` and is skipped without anything
 * being written. Children are opened through the parent's own descriptor, so the walk stays inside
 * the tree it started in even if a name above it is replaced while it runs.
 */
const loosen = (at: string, mode: number, depth = 0): void => {
  if (depth > DEPTH) return
  const fd = pin(at)
  if (fd === null) return
  try {
    setMode(fd, mode)
    let entries: readonly string[]
    try {
      entries = readdirSync(held(fd))
    } catch {
      return
    }
    for (const entry of entries) loosen(join(held(fd), entry), 0o700, depth + 1)
  } finally {
    closeSync(fd)
  }
}

/**
 * Whatever is left when the process is genuinely finished.
 *
 * NOTHING HERE FAILS OPEN (Codex MEDIUM). The first version caught every `readdirSync` error
 * and returned as though the root were gone, and swallowed every `rmSync` error — so a permission
 * or ownership problem on the sentinel's own root produced a CLEAN REPORT over a directory it
 * could not read, and a root that could not be removed accumulated one per run: precisely the
 * fail-open shape, and precisely the accumulation, this file exists to make unreachable. Only
 * ENOENT is treated as "already removed"; every other error is repaired-and-retried where this
 * uid is allowed to, and then named and failed either way.
 */
/**
 * Directories made OUTSIDE `own`: throwaway clusters and trusted report trees go under `scratchRoot()`
 * (tests/helpers/scratch-root.ts), which must sit below a root-owned sticky ancestor, so they cannot live in `own` and the
 * sweep below never saw them. Every `mkdtemp` this process makes is therefore recorded (see the patch below), and a path
 * outside `own` that still exists at exit is a leak: named, removed, and failed, exactly like a leak in `own`.
 */
const createdOutside = new Set<string>()

const noteCreated = (made: unknown): void => {
  if (typeof made !== 'string') return
  const resolved = resolve(made)
  const inside = relative(own, resolved)
  if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) return
  createdOutside.add(resolved)
}

const realFs = createRequire(`${process.cwd()}/`)('node:fs') as Record<string, unknown> & { promises: Record<string, unknown> }
const patchMkdtemp = (target: Record<string, unknown>, name: string, wrap: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown): void => {
  const original = target[name]
  if (typeof original === 'function') target[name] = wrap(original as (...args: unknown[]) => unknown)
}
patchMkdtemp(realFs, 'mkdtempSync', (original) => function recordedMkdtempSync(this: unknown, ...args: unknown[]) {
  const made = original.apply(this, args)
  noteCreated(made)
  return made
})
patchMkdtemp(realFs.promises, 'mkdtemp', (original) => async function recordedMkdtemp(this: unknown, ...args: unknown[]) {
  const made = await original.apply(this, args)
  noteCreated(made)
  return made
})
patchMkdtemp(realFs, 'mkdtemp', (original) => function recordedMkdtempCallback(this: unknown, ...args: unknown[]) {
  const last = args.length - 1
  const callback = args[last]
  if (typeof callback === 'function') {
    args[last] = (error: unknown, made: unknown, ...rest: unknown[]) => {
      if (!error) noteCreated(made)
      return (callback as (...a: unknown[]) => unknown)(error, made, ...rest)
    }
  }
  return original.apply(this, args)
})

const sweepScratch = (): void => {
  const subject = process.argv[1] ?? '<unknown entry point>'
  const survivors: string[] = []
  for (const dir of createdOutside) {
    try {
      lstatSync(dir)
      survivors.push(dir)
    } catch (error) {
      if (!isMissing(error)) {
        process.stderr.write(`temp-dir sentinel: could not examine ${dir}: ${describe(error)}\n`)
        if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1
      }
    }
  }
  for (const dir of survivors) {
    for (let attempt = 0; attempt <= REPAIRS; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true })
        break
      } catch (error) {
        if (attempt === REPAIRS) {
          process.stderr.write(`temp-dir sentinel: could not remove ${dir}: ${describe(error)}\n`)
        } else loosen(dir, 0o700)
      }
    }
  }
  if (survivors.length === 0) return
  if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1
  process.stderr.write(
    `temp-dir leak: ${survivors.length} entr${survivors.length === 1 ? 'y' : 'ies'} survived ${subject} outside the private TMPDIR (made with mkdtemp under the scratch root):\n` +
      `${survivors.slice().sort().map((entry) => `  ${entry}`).join('\n')}\n` +
      'Remove each where it is made.\n',
  )
}

const settle = (): void => {
  sweepScratch()
  let leftovers: readonly string[] | null = null
  let unreadable: string | null = null

  for (let attempt = 0; attempt <= REPAIRS; attempt += 1) {
    try {
      leftovers = readdirSync(own).filter((entry) => !TOOLCHAIN.test(entry))
      break
    } catch (error) {
      // The ONLY error that means "already removed": a harness removed `tmpdir()` itself, which is
      // its own problem but not a leak, and there is nothing left to measure.
      if (isMissing(error)) return
      // Recorded on the FIRST failure and kept even if a later attempt succeeds. A root that went
      // unreadable mid-run is itself the defect — the count below was taken through a repair the
      // sentinel had to make, and a run that says nothing about that is the fail-open again.
      unreadable ??= describe(error)
      setModeAt(own, 0o1777)
    }
  }

  // Remove first, and unconditionally: the exit code is advisory, the removal is the part that
  // stops the accumulation. Failing to remove must not mask the report below — but it must not be
  // silent either, so an unremovable root is carried down to the report as residue.
  let residue: string | null = null
  for (let attempt = 0; attempt <= REPAIRS; attempt += 1) {
    try {
      rmSync(own, { recursive: true, force: true })
      residue = null
      break
    } catch (error) {
      residue = describe(error)
      loosen(own, 0o700)
    }
  }

  const problems: string[] = []
  if (unreadable !== null) problems.push(`could not enumerate ${own}: ${unreadable}`)
  if (residue !== null) problems.push(`could not remove ${own}: ${residue}`)

  if (problems.length === 0 && leftovers !== null && leftovers.length === 0) return

  // A test file that already failed keeps its own exit code; this only speaks when nothing else did.
  if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1

  const subject = process.argv[1] ?? '<unknown entry point>'

  for (const problem of problems) {
    process.stderr.write(
      `temp-dir sentinel: ${problem}\n` +
        `The sentinel could not do its job over its own root during ${subject}, so a clean report ` +
        'from this run would not have meant anything. Repairing the mode and retrying is already ' +
        'attempted; what is left needs an owner who can read or remove the path named above.\n',
    )
  }

  if (leftovers === null || leftovers.length === 0) return

  const listed = leftovers.slice().sort().map((entry) => `  ${entry}`)
  process.stderr.write(
    `temp-dir leak: ${leftovers.length} ` +
      `entr${leftovers.length === 1 ? 'y' : 'ies'} survived ${subject}:\n${listed.join('\n')}\n` +
      'Each name begins with the prefix its creating call passed, so grep the file above for that ' +
      'prefix. Remove it where it is made — or, where the directory outlives the scope that made ' +
      'it, obtain it from tests/scripts/temp-dir.ts, whose creation and removal are one call.\n',
  )
}

/**
 * STRICTLY AFTER EVERY OTHER 'exit' LISTENER, WHETHER IT RETURNED OR THREW.
 *
 * Listeners run in registration order and this module is loaded by `--import`, i.e. before any
 * test file — so an ordinary listener here runs FIRST and sees the directories that exit-time
 * cleanup is about to remove. That is not a hypothetical: `tests/scripts/temp-dir.ts` drains its
 * own set from an `exit` hook, and the first version of this file reported the directories it was
 * in the middle of removing as leaks — 16 in install-rerun-preserves-credentials, 2 in
 * deploy-order.
 *
 * Wrapping `emit` is what makes "still there at exit" mean it, rather than meaning "still there
 * at the moment the earliest-registered listener happened to look". It also holds for cleanup
 * this file knows nothing about — a library's own exit handler, a future harness's.
 *
 * AND THE SWEEP IS IN A `finally` (Codex MEDIUM). EventEmitter stops delivering the moment a
 * listener throws, so a statement after the emit call runs only when every listener succeeded —
 * which is the opposite of the case that matters, because a process dying badly is exactly when
 * residue is likeliest. Written as a sequence, a single throwing exit listener anywhere in the
 * process meant the private root was never enumerated and never removed, and the accumulation this
 * file exists to make unreachable came back one directory per failing run.
 *
 * The sweep's own failure is not allowed to swallow the listener's, either: `settle` handles the
 * errors it expects, and anything left is reported and failed here rather than replacing whatever
 * was already on its way out.
 */
const emit = process.emit.bind(process)
process.emit = function sentinelEmit(this: unknown, name: string | symbol, ...args: unknown[]) {
  if (name !== 'exit') return emit(name as never, ...(args as never[]))
  try {
    return emit(name as never, ...(args as never[]))
  } finally {
    try {
      settle()
    } catch (error) {
      if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1
      process.stderr.write(`temp-dir sentinel: the sweep itself failed: ${describe(error)}\n`)
    }
  }
} as typeof process.emit

/**
 * A SIGNAL SKIPS 'exit' ENTIRELY. The runner kills a file that times out or is cancelled with SIGTERM, and Node's default
 * action then ends the process without emitting 'exit' — so no cleanup listener (a harness's, the cluster registry in
 * tests/scripts/real-postgres-cluster.ts, this sentinel's own sweep) would run and everything the process made would stay.
 * Run the exit sequence by hand, through the wrapper above, then die of the same signal so the parent still sees it.
 */
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  const onSignal = (): void => {
    process.removeListener(signal, onSignal)
    try {
      process.emit('exit', 1)
    } finally {
      process.kill(process.pid, signal)
    }
  }
  process.on(signal, onSignal)
}
