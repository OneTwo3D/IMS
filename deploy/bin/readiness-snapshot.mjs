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
// KEEP THE KEY LIST IN STEP with CONFIG_IDENTITY_KEYS in lib/ops/config-identity.ts (a test compares them).

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs'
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
    docker: (args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000, env: dockerChildEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 }),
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

function main(argv) {
  const at = argv.indexOf('--out')
  const out = at >= 0 ? argv[at + 1] : undefined
  if (argv.length !== 2 || at !== 0 || !out || out.startsWith('--')) { console.error('Usage: readiness-snapshot.mjs --out <file>'); return 2 }
  if (typeof process.getuid === 'function' && process.getuid() !== 0) { console.error('Refusing: run as root (docker and the serving container are needed, and the file must be root-owned).'); return 2 }
  const interpreter = interpreterProblem()
  if (interpreter) { console.error(`Refusing: the node binary running this helper is not root's (${interpreter}). Run it as: /usr/bin/node ${process.argv[1]} --out <file>`); return 2 }
  let served
  try { served = readServedDeployment() } catch (error) { console.error(`Refusing: ${error.message}`); return 1 }
  const target = path.resolve(out)
  try {
    writeSnapshotFile(target, buildSnapshot(served))
  } catch (error) {
    console.error(`Refusing: could not write ${target} (${error.code ?? error.message}).`)
    return 1
  }
  console.error(`Wrote the deployment snapshot of slot ${served.slot} (release ${served.release}, ${Object.keys(served.env).length} listed configuration keys) to ${target}`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
