#!/usr/bin/node
// READINESS SNAPSHOT: what the SERVING blue/green container is, for the readiness gate. Run as ROOT on the deploy host:
//
//   /usr/bin/node /usr/local/lib/ims-deploy/readiness-snapshot.mjs --out /var/lib/ims-readiness/deployment.json
//
// The directory /var/lib/ims-readiness is root-owned, mode 0755, NOT sticky (host-bootstrap.sh creates it): the `ims` account cannot create anything in it,
// so it cannot pre-create the target or a temporary name to block the snapshot. Run it with the ROOT-owned node, /usr/bin/node (the shebang names it; the interpreter check below only catches an honest misconfiguration: a tampered interpreter skips it, so the real guard is invoking a root-owned node).
//
// WHY A SEPARATE ROOT-OWNED FILE. Reading the serving container needs root (docker) and nginx on this host. The IMS checkout is writable by the
// `ims` account, so root must never run code from it: this file is installed by host-bootstrap.sh next to deploy.sh (root-owned, outside the
// checkout) and has NO imports from the repository, only Node built-ins. It writes a root-owned JSON snapshot; the gate and the rehearsal, which run as
// `ims`, read that file only if root owns it and nobody else can write it (lib/ops/artefact-identity.ts).
//
// The slot logic mirrors deploy/bin/lib.sh (header_slot, reconcile_state): the slot the RUNNING nginx serves is the X-IMS-Slot header of
// ${IMS_FRONT_URL}/login (loopback only); deploy/current ("<full sha> <slot>" in IMS_DEPLOY_DIR) must name the same slot, the container must be
// running and its image tag must be the recorded sha; /app/RELEASE_SHA inside it must equal that tag. Any disagreement is an error, never a guess.
// There is NO checkout fallback. Docker is run with an argument vector (no shell); the container environment (`docker inspect` Config.Env) is
// parsed literally in this process and filtered to the listed non-secret keys before anything is written: secrets never leave this process.
//
// PACK MIRROR (--pack-mirror <dir>). The reconciliation pack's report chain lives INSIDE the container (uid 1001, files 0600, dirs 0700), so the gate,
// which runs as `ims`, cannot read it. With --pack-mirror this helper copies the chain out with `docker cp` (no shell) into a root-owned staging directory,
// refuses it whole on a symlink, a non-regular file, a hard link, a name the pack never writes or a tree deeper than the pack's layout, then makes it
// root:<ims group> 0750/0640, stamps it (MIRROR.json: copy time, slot, release, source) and swaps it into place. The gate reads the mirror with its own
// unchanged chain verifier and believes it only while the root-written stamp is fresh. Trust moves to root's copy: the container can forge its own chain
// (as ever) but `ims` cannot forge the mirror. The source is probed first with `docker exec` (it must exist, be a real directory with no symlink in its path, and be
// smaller than PACK_MIRROR_MAX_BYTES by `du`; a source that does not exist yet is an empty mirror, any other failure is a refusal), the copy has its own timeout, a copy
// that holds more than the byte or entry cap is refused, and a copy that holds the pack's run lock (the pack holds it for its WHOLE run) is refused at once: re-run after the pack finishes. A refused refresh REMOVES the previous
// mirror (an older green report must not outlive a newer red one). Leftover staging directories are removed only when older than half an hour (a concurrent run's live one is not).
// A cleanup failure after the swap is a warning, not a failure: the new mirror is in place. Only one run works on a mirror at a time: a root-only lock file in the mirror's parent covers the whole refresh and the removal after a refusal (the deployment snapshot is written first, outside it); a run that cannot get it stops without touching the mirror.
// The byte and entry caps default to PACK_MIRROR_MAX_BYTES / PACK_MIRROR_MAX_ENTRIES and can be raised (or lowered) with IMS_PACK_MIRROR_MAX_BYTES / IMS_PACK_MIRROR_MAX_ENTRIES in the helper's environment. KEEP THE REPORT NAME RULES BELOW IN STEP with lib/reconciliation-pack/{report,constants}.ts (a test compares them).
//
// KEEP THE KEY LIST IN STEP with CONFIG_IDENTITY_KEYS in lib/ops/config-identity.ts (a test compares them).

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants as fsConstants, existsSync, fchmodSync, fsyncSync, lchownSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const SNAPSHOT_KEYS = [
  'IMS_INSTANCE_ROLE', 'PRODUCER_HOLD_ENFORCED_DESTINATIONS', 'XERO_ACCOUNTING_OUTBOX_ENABLED', 'XERO_DAILY_BATCH_LIMIT', 'XERO_REQUIRE_DEMO_ORG',
  'XERO_TENANT_ID', 'XERO_ALLOWED_TENANT_IDS', 'XERO_ALLOWED_TENANT_NAMES', 'XERO_BLOCKED_TENANT_IDS', 'WC_ADMISSION_REFUSAL_TTL_DAYS',
  'WC_PENDING_FX_ORDER_NOTIFY_THRESHOLD', 'WC_WEBHOOK_INBOX_PROCESS_PAGE_SIZE', 'WC_WEBHOOK_INBOX_STALE_PROCESSING_MS', 'WC_WEBHOOK_INBOX_MAX_ATTEMPTS',
  'FILE_SCAN_MODE',
]

const BUILD_ID = /^[A-Za-z0-9_-]{4,64}$/
const FULL_SHA = /^[0-9a-f]{40}$/
const LOOPBACK_FRONT_URL = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/
export const PACK_RUN_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/
export const PACK_REPORT_FILE_NAMES = ['reconciliation-pack.json', 'reconciliation-pack.md', 'evidence.jsonl']
export const PACK_DEFAULT_REPORT_DIR = '/var/lib/onetwoinventory/reconciliation-pack-reports'
export const PACK_STATE_ROOT = '/var/lib/onetwoinventory/'
export const PACK_MIRROR_STAMP_FILE = 'MIRROR.json'
export const PACK_LOCK_FILE = '.run.lock'
/** The most the copy may hold, by `du` in the container before the copy and by a walk of the copy before it is judged. A real chain is kilobytes per run. */
export const PACK_MIRROR_MAX_BYTES = 512 * 1024 * 1024
export const PACK_MIRROR_MAX_ENTRIES = 25_000
/** The lock file in the mirror's parent directory (root-made: a complete temporary file hard-linked to this name, so it is never seen empty). Its name does not match STALE_STAGING_RE, so the leftover cleanup never touches it. */
export const PACK_MIRROR_LOCK_FILE = '.pack-mirror.lock'
const CAP_ENV = { maxBytes: 'IMS_PACK_MIRROR_MAX_BYTES', maxEntries: 'IMS_PACK_MIRROR_MAX_ENTRIES' }

/**
 * The byte and entry caps in force: the defaults above unless the helper's environment sets IMS_PACK_MIRROR_MAX_BYTES / IMS_PACK_MIRROR_MAX_ENTRIES (plain positive integers).
 * The defaults suit a normal chain (5000 runs of three small files fit in 25,000 entries); the reader accepts evidence files of up to 128 MB, so an installation with a larger chain raises the byte cap.
 * A value that is not a positive safe integer throws: a mistyped cap is a refusal, never a silent fall back to a different one.
 */
export function packMirrorCaps(env = process.env) {
  const read = (key, fallback) => {
    const raw = env[key]
    if (raw === undefined || raw === '') return fallback
    if (!/^[1-9][0-9]{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`${key} must be a positive whole number (got ${JSON.stringify(String(raw).slice(0, 40))})`)
    return Number(raw)
  }
  return { maxBytes: read(CAP_ENV.maxBytes, PACK_MIRROR_MAX_BYTES), maxEntries: read(CAP_ENV.maxEntries, PACK_MIRROR_MAX_ENTRIES) }
}
export const PACK_COPY_TIMEOUT_MS = 180_000
export const STALE_STAGING_MIN_AGE_MS = 30 * 60_000
/** The lock's debris is judged by file mtime, which a clock step (NTP correction, a VM resumed) can move by hours; a live run's temporary file lives for microseconds and its moved-away lock for two renames, so the window is much wider than the staging directories' (those are in use for a whole copy). */
export const LOCK_LEFTOVER_MIN_AGE_MS = 6 * 3_600_000
export const PACK_TMP_NAME_RE = /^\.(reconciliation-pack\.json|reconciliation-pack\.md|evidence\.jsonl)\.[0-9a-f]{12}\.tmp$/
export const STALE_STAGING_RE = /^\.pack-mirror-(old-)?[0-9a-f]{16}$/
/** The lock's own debris: the temporary file of a run that crashed before linking it, and a stale lock moved away and not deleted. Regular root-owned files older than LOCK_LEFTOVER_MIN_AGE_MS (6 hours, not the staging directories' half hour: a clock step must not make a live run's file look old) are swept with the leftover directories. */
export const LOCK_LEFTOVER_RE = /^\.pack-mirror\.lock\.(tmp|stale)-[0-9a-f]{12}$/
const DOCKER_ENV_PASSTHROUGH = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR']

export function dockerChildEnv(env = process.env) {
  const out = { PATH: env.PATH ?? '', HOME: env.HOME ?? '/tmp' }
  for (const key of DOCKER_ENV_PASSTHROUGH) if (env[key]) out[key] = env[key]
  return out
}

export function defaultDeps(frontUrl = process.env.IMS_FRONT_URL ?? 'http://127.0.0.1:3000') {
  if (!LOOPBACK_FRONT_URL.test(frontUrl)) throw new Error("IMS_FRONT_URL must be http://127.0.0.1:<port> or http://localhost:<port>: the serving slot has to be confirmed by this host's own nginx")
  return {
    readFile: (file) => readFileSync(file, 'utf8'),
    exists: (file) => existsSync(file),
    docker: (args, opts = {}) => execFileSync('docker', args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 30_000, env: dockerChildEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 }),
    headerSlot: () => {
      try {
        const out = execFileSync('curl', ['-sI', '--max-time', '5', `${frontUrl}/login`], { encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH ?? '' }, stdio: ['ignore', 'pipe', 'ignore'] })
        const line = out.replace(/\r/g, '').split('\n').find((l) => l.toLowerCase().startsWith('x-ims-slot:'))
        return line ? line.slice(line.indexOf(':') + 1).trim() : null
      } catch {
        return null
      }
    },
  }
}

function cleanBuildId(raw, where) {
  const id = raw.trim()
  if (!BUILD_ID.test(id)) throw new Error(`${where} does not hold a build id`)
  return id
}

/** `docker inspect --format '{{json .Config.Env}}'` -> the listed keys only. Literal: the value is everything after the first `=`. */
export function parseContainerEnv(json) {
  const parsed = JSON.parse(json)
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) throw new Error('the container environment is not a list of KEY=value strings')
  const out = {}
  for (const entry of parsed) {
    const at = entry.indexOf('=')
    if (at > 0 && SNAPSHOT_KEYS.includes(entry.slice(0, at))) out[entry.slice(0, at)] = entry.slice(at + 1)
  }
  return out
}

/** Throws when the serving deployment cannot be identified. */
export function readServedDeployment(opts = {}, deps = defaultDeps()) {
  const deployDir = opts.deployDir ?? process.env.IMS_DEPLOY_DIR ?? '/srv/ims/deploy'
  if (!deps.exists(deployDir)) throw new Error(`the deploy directory ${deployDir}${process.env.IMS_DEPLOY_DIR ? ' (IMS_DEPLOY_DIR)' : ''} does not exist: this host is not a blue/green deployment (there is no checkout fallback)`)
  const currentFile = path.join(deployDir, 'current')
  let line
  try {
    line = deps.readFile(currentFile).split('\n')[0].trim()
  } catch (error) {
    throw new Error(`${currentFile} cannot be read (${error.message}); the slot serving this deployment is unknown`)
  }
  const [recorded, slot, ...rest] = line.split(/\s+/)
  if (rest.length > 0 || !recorded || !FULL_SHA.test(recorded) || (slot !== 'blue' && slot !== 'green')) throw new Error(`${currentFile} does not hold "<full sha> <blue|green>"`)
  const served = deps.headerSlot()
  if (served !== 'blue' && served !== 'green') throw new Error(`nginx does not report a serving slot (X-IMS-Slot is ${served === null ? 'unreadable' : JSON.stringify(served)}); the serving slot cannot be confirmed`)
  if (served !== slot) throw new Error(`nginx serves the ${served} slot but ${currentFile} names ${slot}: an earlier deploy was interrupted; let deploy.sh reconcile it (deploy/bin/lib.sh reconcile_state) before gating`)
  const name = `ims-${slot}`
  const inspect = (format) => {
    try {
      return deps.docker(['inspect', '--format', format, name]).trim()
    } catch (error) {
      throw new Error(`docker could not inspect the serving container ${name} (${error.message.split('\n')[0]})`)
    }
  }
  if (inspect('{{.State.Running}}') !== 'true') throw new Error(`the serving container ${name} is not running`)
  const tag = inspect('{{.Config.Image}}').split(':').pop() ?? ''
  if (tag !== recorded) throw new Error(`the serving container ${name} runs image tag ${tag || 'none'}, but ${currentFile} records ${recorded}`)
  const exec = (file) => {
    try {
      return deps.docker(['exec', name, 'cat', file])
    } catch (error) {
      throw new Error(`could not read ${file} from the serving container ${name} (${error.message.split('\n')[0]})`)
    }
  }
  let releaseText
  try { releaseText = exec('/app/RELEASE_SHA').trim() } catch (error) { throw new Error(`${error.message}; an image built before the release sha was baked in cannot be tied to a commit: redeploy a current image`) }
  if (!FULL_SHA.test(releaseText)) throw new Error('/app/RELEASE_SHA in the serving container does not hold a full commit sha')
  if (releaseText !== tag) throw new Error(`the serving container ${name} carries release ${releaseText} inside, but its image tag is ${tag}`)
  const buildId = cleanBuildId(exec('/app/.next/BUILD_ID'), `/app/.next/BUILD_ID in ${name}`)
  let env
  try {
    env = parseContainerEnv(inspect('{{json .Config.Env}}'))
  } catch (error) {
    throw new Error(`the environment of ${name} could not be read (${error.message})`)
  }
  return { slot, release: releaseText, buildId, env }
}

export function buildSnapshot(served, now = new Date()) {
  return { version: 1, generatedAt: now.toISOString(), slot: served.slot, release: served.release, buildId: served.buildId, env: served.env }
}

/** Writes the snapshot root-owned, mode 0644 (explicit, whatever the umask), under a temporary name then renamed over `target`: a re-run replaces it. */
export function writeSnapshotFile(target, snapshot) {
  try {
    if (!lstatSync(target).isFile()) throw new Error(`${target} exists and is not a regular file (a symlink or directory is never replaced)`)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const temp = `${target}.tmp-${randomBytes(8).toString('hex')}`
  let fd = null
  try {
    fd = openSync(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
    writeSync(fd, `${JSON.stringify(snapshot, null, 2)}\n`)
    fchmodSync(fd, 0o644)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(temp, target)
  } catch (error) {
    if (fd !== null) closeSync(fd)
    try { unlinkSync(temp) } catch { /* the temporary name may not exist */ }
    throw error
  }
}

/** RECONCILIATION_PACK_REPORT_DIR from the container's `docker inspect {{json .Config.Env}}` text; unset means the image default. Throws on anything not strictly under the state volume. */
export function packSourceDir(envJson) {
  const parsed = JSON.parse(envJson)
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) throw new Error('the container environment is not a list of KEY=value strings')
  const entry = parsed.find((e) => e.startsWith('RECONCILIATION_PACK_REPORT_DIR='))
  const dir = entry === undefined ? PACK_DEFAULT_REPORT_DIR : entry.slice(entry.indexOf('=') + 1)
  if (!path.posix.isAbsolute(dir) || dir.split('/').includes('..') || path.posix.normalize(dir) !== dir || !dir.startsWith(PACK_STATE_ROOT) || dir.length <= PACK_STATE_ROOT.length || dir.includes('\0') || dir.endsWith('/')) {
    throw new Error(`RECONCILIATION_PACK_REPORT_DIR in the container is not a normalised absolute path under ${PACK_STATE_ROOT}`)
  }
  return dir
}

/** The primary gid of `account` from /etc/passwd text. Throws when the account is absent or the line is malformed. */
export function accountGid(passwdText, account) {
  for (const line of passwdText.split('\n')) {
    const fields = line.split(':')
    if (fields[0] === account) {
      const gid = Number(fields[3])
      if (!Number.isInteger(gid) || gid < 0) throw new Error(`the passwd entry of ${account} has no numeric group id`)
      return gid
    }
  }
  throw new Error(`the account ${account} does not exist on this host`)
}

/** Total bytes and entry count of the copied tree, walked without following links. Throws when either cap is exceeded (a compromised container filling the host, or a symlinked source that copied a whole filesystem). */
export function assertCopyWithinCaps(root, maxBytes = PACK_MIRROR_MAX_BYTES, maxEntries = PACK_MIRROR_MAX_ENTRIES) {
  let bytes = 0
  let entries = 0
  const pending = [root]
  while (pending.length > 0) {
    const dir = pending.pop()
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name)
      const info = lstatSync(full)
      entries += 1
      if (entries > maxEntries) throw new Error(`the copied chain holds more than ${maxEntries} entries (raise ${CAP_ENV.maxEntries} if this chain is genuinely this large)`)
      if (info.isDirectory()) pending.push(full)
      else bytes += info.size
      if (bytes > maxBytes) throw new Error(`the copied chain holds more than ${maxBytes} bytes (raise ${CAP_ENV.maxBytes} if this chain is genuinely this large)`)
    }
  }
}

/** Walks the copied tree and returns every path with its depth (directories first). Throws on anything the pack never writes. Top level: only run directories are kept (the pack's lock and claim files are not copied on). */
function vetCopiedChain(root) {
  const dirs = [root]
  const files = []
  for (const name of readdirSync(root)) {
    const full = path.join(root, name)
    const info = lstatSync(full)
    if (!PACK_RUN_ID_RE.test(name)) {
      // The pack's own lock, reclaim guard and sequence-claim files live beside the runs; the gate never reads them. They do not enter the mirror.
      rmSync(full, { recursive: true, force: true })
      continue
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${name} in the copied chain is not a real directory`)
    // An interrupted publication leaves `.<report file>.<12 hex>.tmp` files in its run directory (lib/reconciliation-pack/publish.ts); the gate's reader ignores them. They are dropped
    // BEFORE the other checks, so the transient second link of a JSON being committed does not count either.
    for (const inner of readdirSync(full)) if (PACK_TMP_NAME_RE.test(inner)) rmSync(path.join(full, inner), { force: true })
    // A run directory with no JSON is an unpublished run (the reader counts it and skips it): it does not enter the mirror.
    if (!readdirSync(full).includes('reconciliation-pack.json')) { rmSync(full, { recursive: true, force: true }); continue }
    dirs.push(full)
    for (const inner of readdirSync(full)) {
      const file = path.join(full, inner)
      const fileInfo = lstatSync(file)
      if (!PACK_REPORT_FILE_NAMES.includes(inner)) throw new Error(`${name}/${inner} in the copied chain is not a file the pack writes`)
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) throw new Error(`${name}/${inner} in the copied chain is not a regular file`)
      if (fileInfo.nlink > 1) throw new Error(`${name}/${inner} in the copied chain has more than one link`)
      files.push(file)
    }
  }
  return { dirs, files }
}


/** Why `dir` and every ancestor are not directories only the listed uids can modify (real, not symlinks, owned by them, no group/other write, sticky or not); null when they are. */
function ancestorsProblem(dir, allowedUids, stat = (p) => lstatSync(p)) {
  let current = path.resolve(dir)
  for (;;) {
    let info
    try { info = stat(current) } catch (error) { return `cannot inspect ${current} (${error.code ?? error.message})` }
    if (info.isSymbolicLink() || !info.isDirectory()) return `${current} is not a real directory`
    if (!allowedUids.includes(info.uid)) return `${current} is not owned by root`
    // No sticky exception: in a sticky world-writable directory (/tmp) another account could still plant a tree and race root's removals.
    if ((info.mode & 0o022) !== 0) return `${current} is writable by group or others`
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** Why an existing `target` may not be replaced; null when it may: absent, empty, or a previous mirror (itself root-owned and root-writable only, with a root-owned single-link regular MIRROR.json that only root can write plus root-owned run directories that only root can write and nothing else; a non-empty directory without the stamp is refused). */
function targetProblem(target, rootUid) {
  let info
  try { info = lstatSync(target) } catch (error) { return error.code === 'ENOENT' ? null : `cannot inspect ${target} (${error.code ?? error.message})` }
  if (info.isSymbolicLink() || !info.isDirectory()) return `${target} exists and is not a directory (a symlink or file is never replaced)`
  if (info.uid !== rootUid || (info.mode & 0o022) !== 0) return `${target} is not a root-owned directory that only root can write`
  const names = readdirSync(target)
  if (names.length > 0 && !names.includes(PACK_MIRROR_STAMP_FILE)) return `${target} is not empty and not a previous pack mirror (it has no ${PACK_MIRROR_STAMP_FILE}); an existing directory is never replaced`
  for (const name of names) {
    const entry = lstatSync(path.join(target, name))
    if (name === PACK_MIRROR_STAMP_FILE) {
      if (!entry.isFile() || entry.uid !== rootUid || entry.nlink > 1 || (entry.mode & 0o022) !== 0) return `${target} holds a ${PACK_MIRROR_STAMP_FILE} that is not a root-owned single-link regular file that only root can write`
    } else if (!PACK_RUN_ID_RE.test(name) || entry.isSymbolicLink() || !entry.isDirectory() || entry.uid !== rootUid || (entry.mode & 0o022) !== 0) {
      return `${target} is not empty and not a previous pack mirror (it holds ${JSON.stringify(name)}, which is not a root-owned run directory that only root can write); an existing directory is never replaced`
    }
  }
  return null
}

/** Runs a docker command whose OWN exit status 1 (empty stderr) is an answer, not a failure: { status: 0, out } or { status: 1 }. Anything else (docker not reachable, a stopped container, a timeout) throws. */
function dockerProbe(deps, args, what) {
  try {
    return { status: 0, out: String(deps.docker(args) ?? '') }
  } catch (error) {
    if (error && error.status === 1 && String(error.stderr ?? '').trim() === '') return { status: 1, out: '' }
    throw new Error(`${what} failed (${String(error?.message ?? error).split('\n')[0]})`)
  }
}

/**
 * Looks at the pack's source directory INSIDE the container before anything is copied. Returns { missing: true } when it does not exist yet (the pack never ran: an empty
 * mirror), otherwise null. Throws when it is not a real directory, has a symlink anywhere in its path (a symlinked source would copy whatever it points at), or `du` says it is larger than the cap.
 */
function probeSource(deps, name, source, maxBytes = PACK_MIRROR_MAX_BYTES) {
  if (dockerProbe(deps, ['exec', name, 'test', '-e', source], 'checking the pack source directory').status === 1) return { missing: true }
  if (dockerProbe(deps, ['exec', name, 'test', '-d', source], 'checking the pack source directory').status === 1) throw new Error(`${source} in ${name} is not a directory`)
  const resolved = dockerProbe(deps, ['exec', name, 'readlink', '-f', source], 'resolving the pack source directory')
  if (resolved.status !== 0 || resolved.out.trim() !== source) throw new Error(`${source} in ${name} is, or lies behind, a symlink (it resolves to ${JSON.stringify(resolved.out.trim().slice(0, 200))})`)
  const sized = dockerProbe(deps, ['exec', name, 'du', '-sk', source], 'measuring the pack source directory')
  const kib = Number(sized.out.trim().split(/\s+/)[0])
  if (sized.status !== 0 || !Number.isFinite(kib) || kib < 0) throw new Error(`the size of ${source} in ${name} could not be read`)
  if (kib * 1024 > maxBytes) throw new Error(`${source} in ${name} holds more than ${maxBytes} bytes, which is more than the byte cap allows (raise ${CAP_ENV.maxBytes} if this chain is genuinely this large); refusing to copy it`)
  return null
}

/**
 * Copies the container's reconciliation-pack chain to `target`, root-owned and group-readable by `imsGid`, with a MIRROR.json stamp. Throws on any problem; the
 * staging directory is removed and a previous mirror is left in place unless the swap itself had started. Returns { runs, source, warnings }: a cleanup problem AFTER the
 * swap is a warning, because the new mirror is in place. `deps.docker(args, { timeoutMs })` is the argument-vector docker runner; `deps.chown(path, uid, gid)` defaults to lchown;
 * `deps.rename`, and `deps.remove` (the post-swap cleanup) default to renameSync and a recursive rmSync.
 */
export function mirrorPackChain({ name, slot, release, envJson, target, imsGid, outFile }, deps, now = new Date()) {
  const source = packSourceDir(envJson)
  const chown = deps.chown ?? ((file, uid, gid) => lchownSync(file, uid, gid))
  const rename = deps.rename ?? renameSync
  const remove = deps.remove ?? ((dir) => rmSync(dir, { recursive: true, force: true }))
  const parent = path.dirname(target)
  const rootUid = deps.rootUid ?? 0
  if (!path.isAbsolute(target)) throw new Error(`${target} is not an absolute path`)
  if (outFile !== undefined) {
    const out = path.resolve(outFile)
    if (target === out || out.startsWith(`${target}/`) || target.startsWith(`${out}/`)) throw new Error(`the mirror directory ${target} equals, contains or lies inside the snapshot file ${out}`)
  }
  const ancestors = ancestorsProblem(parent, deps.ancestorUids ?? [0], deps.lstat)
  if (ancestors !== null) throw new Error(`the mirror's parent directory is not root-controlled (${ancestors})`)
  const problem = targetProblem(target, rootUid)
  if (problem !== null) throw new Error(problem)
  // Only now, with the location judged safe, are leftovers of an interrupted earlier run removed: root-owned ones older than STALE_STAGING_MIN_AGE_MS only, so a
  // concurrent run's live staging or aside directory is never deleted from under it.
  // The sweep is best effort per entry: another run's file can vanish between the listing and the look (a lock's temporary file lives for microseconds), and that must never fail a refresh (which would remove the previous mirror).
  // The lock's debris is judged by lstat (never follows a link): a plain regular file, root's, old enough that no live run can still be using it.
  const warnings = []
  const sweepLstat = deps.sweepLstat ?? ((file) => lstatSync(file))
  let leftovers = []
  try { leftovers = readdirSync(parent) } catch (error) { warnings.push(`the directory ${parent} could not be listed for leftovers (${error.code ?? error.message}); old leftovers were not swept`) }
  for (const leftover of leftovers) {
    const isDirLeftover = STALE_STAGING_RE.test(leftover)
    if (!isDirLeftover && !LOCK_LEFTOVER_RE.test(leftover)) continue
    const file = path.join(parent, leftover)
    try {
      const info = sweepLstat(file)
      if (info.uid !== rootUid || now.getTime() - info.mtimeMs <= (isDirLeftover ? STALE_STAGING_MIN_AGE_MS : LOCK_LEFTOVER_MIN_AGE_MS)) continue
      if (isDirLeftover) { if (info.isDirectory()) rmSync(file, { recursive: true, force: true }) } else if (info.isFile() && !info.isSymbolicLink()) unlinkSync(file)
    } catch (error) {
      if (error.code !== 'ENOENT') warnings.push(`the leftover ${file} could not be swept (${error.code ?? error.message}); remove it by hand`)
    }
  }
  const staging = path.join(parent, `.pack-mirror-${randomBytes(8).toString('hex')}`)
  const old = path.join(parent, `.pack-mirror-old-${randomBytes(8).toString('hex')}`)
  mkdirSync(staging, { mode: 0o700 }) // not recursive: EEXIST is a refusal. It stays root:0700 throughout: docker cp may give the COPY the container's uid, and that uid must not be able to reach it.
  const copy = path.join(staging, 'chain')
  let swapped = false
  try {
    const caps = deps.caps ?? packMirrorCaps(deps.env ?? process.env)
    const probe = probeSource(deps, name, source, caps.maxBytes)
    mkdirSync(copy, { mode: 0o700 })
    if (probe === null) {
      // The pack holds its run lock for its WHOLE run, and a copy taken during a publication can hold a JSON the source later retracts: a copy that holds the lock is refused at
      // once (re-run this helper after the pack finishes). A stale lock left by a crashed run also blocks the mirror until an operator clears it.
      try {
        deps.docker(['cp', `${name}:${source}/.`, copy], { timeoutMs: PACK_COPY_TIMEOUT_MS })
      } catch (error) {
        throw new Error(`docker cp of the pack chain failed (${String(error?.message ?? error).split('\n')[0]})`)
      }
      assertCopyWithinCaps(copy, caps.maxBytes, caps.maxEntries)
      if (readdirSync(copy).includes(PACK_LOCK_FILE)) throw new Error("the pack's run lock was present in the copy (a pack run is under way, or a stale lock was left behind: see the pack's LOCK_UNPROVABLE); re-run this helper after the pack finishes")
    }
    const { dirs, files } = vetCopiedChain(copy)
    for (const file of files) { chown(file, 0, imsGid); chmodSync(file, 0o640) }
    for (const dir of dirs.slice(1)) { chown(dir, 0, imsGid); chmodSync(dir, 0o750) }
    const stamp = path.join(copy, PACK_MIRROR_STAMP_FILE)
    let fd = null
    try {
      fd = openSync(stamp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
      writeSync(fd, `${JSON.stringify({ version: 1, copiedAt: now.toISOString(), slot, release, sourceDir: source }, null, 2)}\n`)
      fsyncSync(fd)
      closeSync(fd)
      fd = null
    } finally {
      if (fd !== null) closeSync(fd)
    }
    chown(stamp, 0, imsGid)
    chmodSync(stamp, 0o640)
    chown(copy, 0, imsGid)
    chmodSync(copy, 0o750)
    let hadOld = true
    try { rename(target, old) } catch (error) { if (error.code !== 'ENOENT') throw error; hadOld = false }
    swapped = true
    rename(copy, target)
    // The new mirror is in place from here: nothing below may turn this run into a failure.
    swapped = false
    if (hadOld) { try { remove(old) } catch (error) { warnings.push(`the previous mirror could not be removed from ${old} (${error.code ?? error.message}); remove it by hand`) } }
    try { remove(staging) } catch (error) { warnings.push(`the staging directory ${staging} could not be removed (${error.code ?? error.message}); remove it by hand (a later run removes it once it is half an hour old)`) }
    return { runs: dirs.length - 1, source, warnings }
  } catch (error) {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* a later run removes it once it is old enough */ }
    // A failed swap puts the previous mirror back (it is still stamped, so it ages out); with none to restore the gate finds no mirror and fails closed. The aside copy is kept when it could not be restored.
    if (swapped && !existsSync(target)) { try { renameSync(old, target) } catch { /* nothing to restore; `old` is left for a later run to clean up */ } }
    if (existsSync(target)) { try { rmSync(old, { recursive: true, force: true }) } catch { /* left for a later run to remove */ } }
    throw error
  }
}

const LOCK_UNPARSEABLE_STALE_MS = 30 * 60_000

/** The process start time (field 22 of /proc/<pid>/stat, in clock ticks since boot) as text, or '0' when it cannot be read. Together with the pid it tells a process from a later one that reused the pid. */
function processStartTicks(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return /^[0-9]+$/.test(fields[19] ?? '') ? fields[19] : '0'
  } catch {
    return '0'
  }
}

/** True when the process named by a lock is still the one that made it: the pid exists AND (when the start time was recorded and can be read) its start time is the recorded one. */
function lockOwnerAlive(pid, startTicks) {
  try { process.kill(pid, 0) } catch (error) { if (error.code !== 'EPERM') return false }
  if (startTicks === '0') return true
  const now = processStartTicks(pid)
  return now === '0' || now === startTicks
}

/**
 * Takes the root-only lock that serialises runs on one mirror: `.pack-mirror.lock` in the mirror's parent (which must be root-controlled, as for the mirror itself), holding "<pid> <start time>".
 * Two runs at once would let the loser delete the winner's fresh mirror or a leftover cleanup delete the winner's aside directory mid-swap, so the caller holds it around the whole refresh or
 * invalidation and a run that cannot get it stops WITHOUT touching the mirror.
 *  - It is made complete or not at all: the content is written to a temporary file, which is hard-linked to the lock name (link fails with EEXIST when the lock exists) and then unlinked, so a crash never leaves an empty lock.
 *  - `release` removes the lock only if the name still refers to the file this run made (device and inode), never another run's lock.
 *  - A lock is stale when its owner (pid AND start time, so a reused pid does not count) is gone, or when it is unparseable and older than 30 minutes. A stale lock is renamed away and the moved file checked to be the one judged;
 *    if it is not, it is linked back. This is best effort, not an atomic compare-and-delete: a third run that creates the lock in the instant between the rename and the link-back makes the give-back fail, and that lock is lost; the window is
 *    two renames wide and only opens when a crashed run's lock is being replaced at the same moment. Operators can always delete the file by hand.
 * Returns { held: true, release } (a no-op release when the parent is not a root-controlled directory: the refresh and the removal refuse on the same test, so nothing is touched), or { held: false, busy: <why> }.
 * A moved-away lock that cannot be given back is left in place, never deleted (it is a live run's lock), and the busy text says two runs may be active.
 * Test seams: deps.pid, deps.isAlive(pid, startTicks), deps.lockRename, deps.nowMs, deps.readLockFile, deps.lockLink, deps.lockUnlinkTmp.
 */
export function acquireMirrorLock(target, deps = {}) {
  const parent = path.dirname(target)
  const lockFile = path.join(parent, PACK_MIRROR_LOCK_FILE)
  const noop = { held: true, release: () => undefined }
  if (!path.isAbsolute(target) || ancestorsProblem(parent, deps.ancestorUids ?? [0], deps.lstat) !== null) return noop
  const pid = deps.pid ?? process.pid
  const isAlive = deps.isAlive ?? lockOwnerAlive
  const lockRename = deps.lockRename ?? renameSync
  const nowMs = deps.nowMs ?? Date.now()
  const content = `${pid} ${processStartTicks(pid)}\n`
  let lostTmp = null // the error code when the temporary file vanished before it could be linked (on the last attempt)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    lostTmp = null
    const tmp = path.join(parent, `${PACK_MIRROR_LOCK_FILE}.tmp-${randomBytes(6).toString('hex')}`)
    let fd = null
    let opened = false
    let linked = false // once the link succeeds the lock is HELD: nothing after that may undo it or retry
    // ENOENT means "no parent directory" only from the open; from the link it means our temporary file was swept away while this run was paused
    try {
      fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
      writeSync(fd, content)
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      opened = true
      const made = lstatSync(tmp)
      ;(deps.lockLink ?? linkSync)(tmp, lockFile)
      linked = true
      // Best effort: the lock is ours now. A temporary name that is already gone (or cannot be removed) is only debris, which the sweep removes later; it must never turn a held lock into a retry.
      try { (deps.lockUnlinkTmp ?? unlinkSync)(tmp) } catch { /* debris only */ }
      let released = false
      return {
        held: true,
        release: () => {
          if (released) return
          released = true
          try {
            const now = lstatSync(lockFile)
            if (now.dev === made.dev && now.ino === made.ino) unlinkSync(lockFile)
          } catch { /* already gone: nothing to release */ }
        },
      }
    } catch (error) {
      if (fd !== null) { try { closeSync(fd) } catch { /* the descriptor is already unusable */ } }
      try { unlinkSync(tmp) } catch { /* it was never made, or is already gone */ }
      if (linked) return { held: false, busy: `the lock ${lockFile} was taken but could not be confirmed (${error.code ?? error.message})` } // unreachable in practice: nothing after the link throws
      if (error.code === 'ENOENT') { if (opened) { lostTmp = error.code; continue } return noop } // lost the temporary file: try again with a new one (busy once the attempts are used up)
      if (error.code !== 'EEXIST') return { held: false, busy: `the lock ${lockFile} could not be made (${error.code ?? error.message})` }
    }
    // The lock exists: judge it.
    let judged
    let text
    try { judged = lstatSync(lockFile); text = (deps.readLockFile ?? ((file) => readFileSync(file, 'utf8')))(lockFile) } catch (error) { if (error.code === 'ENOENT') continue; return { held: false, busy: `the lock ${lockFile} could not be read (${error.code ?? error.message})` } }
    const match = /^([0-9]+) ([0-9]+)\n$/.exec(text)
    const owner = match === null ? 0 : Number(match[1])
    const stale = match === null ? nowMs - judged.mtimeMs > LOCK_UNPARSEABLE_STALE_MS : owner < 1 || !isAlive(owner, match[2])
    if (!stale) return { held: false, busy: `another run holds ${lockFile} (${match === null ? 'its content is not a pid yet' : `pid ${owner}`}); if no run is under way, delete that file` }
    const away = `${lockFile}.stale-${randomBytes(6).toString('hex')}`
    try {
      lockRename(lockFile, away)
      const moved = lstatSync(away)
      if (moved.dev !== judged.dev || moved.ino !== judged.ino || readFileSync(away, 'utf8') !== text) {
        // What was moved is not the lock that was judged (another run replaced it first): give it back if the name is still free, and stop either way.
        try { linkSync(away, lockFile) } catch {
          // The give-back failed (the name was taken again, or the link could not be made). The moved file is some run's live lock, so it is NOT deleted: it is left where it is and two runs may now be active.
          return { held: false, busy: `another run took ${lockFile} while it was being judged stale, and its lock could not be given back: it was left at ${away} and two runs may be active; check that no run is under way, then delete ${away} (a later run removes it once it is six hours old, counted from when the lock was created)` }
        }
        unlinkSync(away)
        return { held: false, busy: `another run took ${lockFile} while it was being judged stale` }
      }
      rmSync(away, { force: true })
    } catch (error) {
      if (error.code !== 'ENOENT') return { held: false, busy: `the stale lock ${lockFile} could not be removed (${error.code ?? error.message})` }
    }
  }
  if (lostTmp !== null) return { held: false, busy: `the lock's temporary file vanished before it could be linked to ${lockFile} (${lostTmp}), twice; something is removing files from ${parent}` }
  return { held: false, busy: `${lockFile} could not be taken (another run is competing for it)` }
}

/**
 * Removes a PREVIOUS mirror (one that passes the same root-owned, stamped checks a replacement would) after a refused refresh: left in place it would stay believed for the rest of its
 * ten minutes, and an older GREEN report must not outlive a newer RED one. The gate then finds no mirror directory and fails closed. Returns { status, detail }: 'clear' (no previous mirror is left to be believed), 'kept' (the previous mirror is STILL IN PLACE and may be believed until it ages out; detail says why) or 'aside-remains' (the target is gone, so the gate fails closed, and only the renamed-aside copy could not be deleted; detail names it).
 * `describeInvalidation` turns that into the sentence the operator reads.
 */
export function invalidateMirror(target, deps = {}) {
  const CLEAR = { status: 'clear' }
  const kept = (detail) => ({ status: 'kept', detail })
  try {
    if (!path.isAbsolute(target)) return kept(`${target} is not an absolute path`)
    const ancestors = ancestorsProblem(path.dirname(target), deps.ancestorUids ?? [0], deps.lstat)
    if (ancestors !== null) return kept(`the previous mirror was left alone: its parent directory is not root-controlled (${ancestors})`)
    try { lstatSync(path.join(target, PACK_MIRROR_STAMP_FILE)) } catch (error) { return error.code === 'ENOENT' ? CLEAR : kept(`cannot inspect the previous mirror (${error.code ?? error.message})`) }
    const problem = targetProblem(target, deps.rootUid ?? 0)
    if (problem !== null) return kept(`the previous mirror was left alone: ${problem}`)
    // Renamed aside FIRST (one atomic step: the stamped target is gone at once), then deleted. Deleting in place could remove MIRROR.json before the run directories, and a gate
    // reading in that moment (or after a kill mid-delete) would see an unstamped root-owned chain and trust it under the default policy.
    const aside = path.join(path.dirname(target), `.pack-mirror-old-${randomBytes(8).toString('hex')}`)
    ;(deps.rename ?? renameSync)(target, aside)
    try { (deps.remove ?? ((dir) => rmSync(dir, { recursive: true, force: true })))(aside) } catch (error) {
      return { status: 'aside-remains', detail: `its remains in ${aside} could not be deleted (${error.code ?? error.message}); delete that directory by hand (a later run removes it once it is half an hour old)` }
    }
    return CLEAR
  } catch (error) {
    // The rename may or may not have happened: look, rather than guess.
    return existsSync(target) ? kept(`the previous mirror could not be removed (${error.code ?? error.message})`) : { status: 'aside-remains', detail: `the previous mirror could not be removed cleanly (${error.code ?? error.message}), but nothing is left at ${target}` }
  }
}

/** The sentence for an invalidateMirror result (a refusal's log line). */
export function describeInvalidation(result) {
  if (result.status === 'clear') return 'Any previous pack mirror was removed, so the gate cannot read an older report as current.'
  if (result.status === 'aside-remains') return `The previous pack mirror is no longer at the mirror path, so the gate cannot read it (it fails closed); only a leftover copy remains: ${result.detail}.`
  return `A previous pack mirror may still be believed until it ages out (10 minutes): ${result.detail}.`
}

/**
 * The interpreter running this file is trusted code only if it is root's: the real path of `process.execPath` and every directory above it must be owned
 * by root and not writable by group or others (a `node` under an `ims`-owned directory, nvm say, would run `ims`'s binary as root). Returns the problem or null.
 * This runs INSIDE the interpreter it judges, so it catches only a misconfigured but honest one: an `ims`-planted binary simply skips it. The real guard
 * is that root invokes a root-owned node from a root-controlled PATH (the shebang is `#!/usr/bin/node`).
 */
export function interpreterProblem(execPath = process.execPath, stat = (p) => lstatSync(p), real = (p) => realpathSync(p)) {
  let resolved
  try { resolved = real(execPath) } catch (error) { return `cannot resolve the node binary ${execPath} (${error.code ?? error.message})` }
  let current = resolved
  for (;;) {
    let info
    try { info = stat(current) } catch (error) { return `cannot inspect ${current} (${error.code ?? error.message})` }
    if (info.uid !== 0) return `${current} is not owned by root`
    if ((info.mode & 0o022) !== 0) return `${current} is writable by group or others`
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** Strict argument parsing: `--out <file>` is required; `--pack-mirror <dir>` and `--pack-mirror-account <name>` are optional, each once. Returns { out, mirror, account } or null. */
export function parseArgs(argv) {
  const out = { out: undefined, mirror: undefined, account: 'ims' }
  const seen = new Set()
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (!['--out', '--pack-mirror', '--pack-mirror-account'].includes(flag) || seen.has(flag) || !value || value.startsWith('--')) return null
    seen.add(flag)
    if (flag === '--out') out.out = value
    else if (flag === '--pack-mirror') out.mirror = value
    else out.account = value
  }
  if (!out.out) return null
  if (seen.has('--pack-mirror-account') && !seen.has('--pack-mirror')) return null
  return out
}

/**
 * The entry point. `io` replaces the host facts for tests: `getuid`, `interpreterProblem`, `readServed`, `deps` (docker, chown, ... as in mirrorPackChain), `readPasswd`, `log`.
 * Exit codes: 0 done (a warning about a leftover is still 0), 1 a refusal after the arguments and account were accepted (the previous pack mirror is then removed, unless another run holds the lock), 2 usage, not root, or a node that is not root's,
 * 3 busy: another run holds the mirror lock, so the mirror (and the previous mirror) was not touched; run it again once that run has finished.
 */
export function main(argv, io = {}) {
  const log = io.log ?? ((line) => console.error(line))
  const args = parseArgs(argv)
  if (args === null) { log('Usage: readiness-snapshot.mjs --out <file> [--pack-mirror <dir> [--pack-mirror-account <name>]]'); return 2 }
  const uid = io.getuid ? io.getuid() : typeof process.getuid === 'function' ? process.getuid() : 0
  if (uid !== 0) { log('Refusing: run as root (docker and the serving container are needed, and the file must be root-owned).'); return 2 }
  const interpreter = (io.interpreterProblem ?? interpreterProblem)()
  if (interpreter) { log(`Refusing: the node binary running this helper is not root's (${interpreter}). Run it as: /usr/bin/node ${process.argv[1]} --out <file>`); return 2 }
  // One run at a time per mirror: everything that can touch the mirror (the refresh, the leftover cleanup, the removal after a refusal) happens under the lock. The deployment snapshot does not touch the mirror,
  // so it is written first and without the lock; a run that cannot get the lock stops before it touches the mirror and says so (it then also does not invalidate: the other run owns the mirror).
  const busyText = (busy) => `Busy: another readiness-snapshot run is working on the pack mirror (${busy}). The mirror was not touched; run it again when that run has finished.`
  // Any refusal from here on, when a mirror was asked for, removes the previous mirror (renamed aside, then deleted): it must not stay believed while the snapshot or the deployment is in doubt.
  const invalidatePrevious = () => {
    if (args.mirror === undefined) return ''
    const mirrorTarget = path.resolve(args.mirror)
    const lock = acquireMirrorLock(mirrorTarget, io.deps ?? {})
    if (!lock.held) return ` The pack mirror was not touched: another run holds its lock (${lock.busy}).`
    try { return ` ${describeInvalidation(invalidateMirror(mirrorTarget, io.deps ?? {}))}` } finally { lock.release() }
  }
  let served
  try { served = (io.readServed ?? readServedDeployment)() } catch (error) { log(`Refusing: ${error.message}.${invalidatePrevious()}`); return 1 }
  const target = path.resolve(args.out)
  try {
    writeSnapshotFile(target, buildSnapshot(served))
  } catch (error) {
    log(`Refusing: could not write ${target} (${error.code ?? error.message}).${invalidatePrevious()}`)
    return 1
  }
  log(`Wrote the deployment snapshot of slot ${served.slot} (release ${served.release}, ${Object.keys(served.env).length} listed configuration keys) to ${target}`)
  if (args.mirror !== undefined) {
    const mirrorTarget = path.resolve(args.mirror)
    const lock = acquireMirrorLock(mirrorTarget, io.deps ?? {})
    if (!lock.held) { log(busyText(lock.busy)); return 3 }
    let deps = io.deps
    try {
      deps ??= defaultDeps()
      const name = `ims-${served.slot}`
      const envJson = deps.docker(['inspect', '--format', '{{json .Config.Env}}', name]).trim()
      const imsGid = accountGid((io.readPasswd ?? (() => readFileSync('/etc/passwd', 'utf8')))(), args.account)
      const result = mirrorPackChain({ name, slot: served.slot, release: served.release, envJson, target: mirrorTarget, imsGid, outFile: target }, deps)
      log(`Mirrored ${result.runs} reconciliation pack run(s) from ${result.source} in ${name} to ${mirrorTarget} (root-owned, group-readable by ${args.account}).`)
      for (const warning of result.warnings) log(`Warning: ${warning}`)
    } catch (error) {
      log(`Refusing: the reconciliation pack mirror was not made (${error.message}). ${describeInvalidation(invalidateMirror(mirrorTarget, deps ?? {}))}`)
      return 1
    } finally {
      lock.release()
    }
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
