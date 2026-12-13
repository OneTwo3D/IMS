/**
 * WHICH DEPLOYED BUILD IS SERVING, AND WITH WHAT CONFIGURATION? Read by the readiness gate (and the config export) from the SERVING container.
 * Needs docker and the host's deploy records, so it runs as root on the deploy host; the fresh-install rehearsal (a non-root account) never
 * calls it.
 *
 * WHICH SLOT. The same reasoning as deploy/bin/lib.sh (`header_slot`, `reconcile_state`): the slot the RUNNING nginx serves is the
 * `X-IMS-Slot` header of `${IMS_FRONT_URL}/login` (blue or green). `deploy/current` (`<sha> <slot>` in IMS_DEPLOY_DIR) must name the same
 * slot: deploy.sh repairs a lagging file itself, but a read-only gate must not guess, so any disagreement is an error that names both. The
 * serving container must be running and its image tag must be the full sha `deploy/current` records.
 *
 * WHAT IS READ FROM THAT CONTAINER, with docker and an argument vector (no shell):
 *   - the release sha it was built from: `/app/RELEASE_SHA`, written by the Dockerfile from the IMS_RELEASE_SHA build argument (image.yml
 *     passes the commit). It must equal the image tag's sha; an image without the file (built before it existed) is refused.
 *   - `/app/.next/BUILD_ID` (the artefact id; the standalone output copies it).
 *   - the listed non-secret keys of the container's ACTUAL environment (`docker inspect` Config.Env, a JSON array of `KEY=value`, split at the
 *     first `=` in this process and filtered to CONFIG_IDENTITY_KEYS before anything else sees it; the rest, secrets included, is dropped here).
 * THERE IS NO CHECKOUT FALLBACK. A missing deploy directory (the default /srv/ims/deploy, or an IMS_DEPLOY_DIR that was set and does not exist) is an
 * error, never a reason to read the checkout's `.next` and the caller's own shell: that path had no release to compare and digested the
 * caller's environment on both sides, so it passed by construction. Non-container installs are retired; a host that is not a blue/green
 * deployment cannot pass the readiness gate.
 *
 * THE FRONT URL is read from IMS_FRONT_URL (as deploy/bin/lib.sh does) but only a loopback origin (http://127.0.0.1:<port> or
 * http://localhost:<port>) is accepted: the slot must be confirmed by THIS host's nginx, not by any other host that answers with the header.
 *
 * A reader that cannot say throws; the gate reports the check unreadable.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pickConfigEnv } from '@/lib/ops/config-identity'

export type ArtefactIdentity = {
  source: 'slot'
  slot: 'blue' | 'green'
  /** The full release sha baked into the serving image. */
  release: string
  buildId: string
}

/** The serving deployment: its identity and the listed (non-secret) keys of its environment. */
export type ServedDeployment = { artefact: ArtefactIdentity; env: Record<string, string> }

const BUILD_ID = /^[A-Za-z0-9_-]{4,64}$/
const FULL_SHA = /^[0-9a-f]{40}$/

export function describeArtefact(id: ArtefactIdentity): string {
  return `${id.buildId} (slot ${id.slot}, release ${id.release})`
}

export const ARTEFACT_IDENTITY_TEXT = {
  gateUnreadable: 'the deployed build (release, .next/BUILD_ID, environment) could not be read',
  releaseMismatch: (reportCommit: string, release: string) => `the rehearsal was run on source commit ${reportCommit}, but the serving container was built from release ${release}; run the rehearsal on the commit that is deployed (or deploy the commit that was rehearsed)`,
} as const

/** The one release comparison. Null when it holds (or there is no container to compare); otherwise the operator message naming both shas. */
export function compareRelease(reportCommit: string | undefined, artefact: ArtefactIdentity): string | null {
  if (typeof reportCommit !== 'string' || !FULL_SHA.test(reportCommit)) return ARTEFACT_IDENTITY_TEXT.releaseMismatch(String(reportCommit), artefact.release)
  return reportCommit === artefact.release ? null : ARTEFACT_IDENTITY_TEXT.releaseMismatch(reportCommit, artefact.release)
}

export type DeploymentDeps = {
  /** Reads a small text file; throws ENOENT when absent. */
  readFile: (file: string) => string
  exists: (file: string) => boolean
  /** Runs docker with this argument vector and returns stdout; throws on a non-zero exit. */
  docker: (args: string[]) => string
  /** The value of the X-IMS-Slot header of the front URL's /login, or null when it cannot be read. */
  headerSlot: () => string | null
}

/** Docker's own client settings are passed through (rootless and context-based hosts need them); nothing else of the caller's environment is. */
const DOCKER_ENV_PASSTHROUGH = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR'] as const

export function dockerChildEnv(env: Record<string, string | undefined> = process.env): NodeJS.ProcessEnv {
  const out: Record<string, string> = { PATH: env.PATH ?? '', HOME: env.HOME ?? '/tmp' }
  for (const key of DOCKER_ENV_PASSTHROUGH) if (env[key]) out[key] = env[key]!
  return out as unknown as NodeJS.ProcessEnv
}

const LOOPBACK_FRONT_URL = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/

export function defaultDeploymentDeps(frontUrl: string = process.env.IMS_FRONT_URL ?? 'http://127.0.0.1:3000'): DeploymentDeps {
  if (!LOOPBACK_FRONT_URL.test(frontUrl)) throw new Error('IMS_FRONT_URL must be http://127.0.0.1:<port> or http://localhost:<port>: the serving slot has to be confirmed by this host\'s own nginx')
  return {
    readFile: (file) => readFileSync(file, 'utf8'),
    exists: (file) => existsSync(file),
    docker: (args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000, env: dockerChildEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 }),
    headerSlot: () => {
      try {
        const out = execFileSync('curl', ['-sI', '--max-time', '5', `${frontUrl}/login`], { encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH ?? '' } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'ignore'] })
        const line = out.replace(/\r/g, '').split('\n').find((l) => l.toLowerCase().startsWith('x-ims-slot:'))
        return line ? line.slice(line.indexOf(':') + 1).trim() : null
      } catch {
        return null
      }
    },
  }
}

function cleanBuildId(raw: string, where: string): string {
  const id = raw.trim()
  if (!BUILD_ID.test(id)) throw new Error(`${where} does not hold a build id`)
  return id
}

/** Parses `docker inspect --format '{{json .Config.Env}}'` and keeps only the listed keys. Literal: the value is everything after the first `=`. */
export function parseContainerEnv(json: string): Record<string, string> {
  const parsed: unknown = JSON.parse(json)
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) throw new Error('the container environment is not a list of KEY=value strings')
  const all: Record<string, string> = {}
  for (const entry of parsed as string[]) {
    const at = entry.indexOf('=')
    if (at > 0) all[entry.slice(0, at)] = entry.slice(at + 1)
  }
  return pickConfigEnv(all)
}

/** Throws when the deployment cannot be identified. `deployDir` is IMS_DEPLOY_DIR (default /srv/ims/deploy). */
export function readServedDeployment(opts: { deployDir?: string } = {}, deps: DeploymentDeps = defaultDeploymentDeps()): ServedDeployment {
  const deployDir = opts.deployDir ?? process.env.IMS_DEPLOY_DIR ?? '/srv/ims/deploy'
  if (!deps.exists(deployDir)) throw new Error(`the deploy directory ${deployDir}${process.env.IMS_DEPLOY_DIR ? ' (IMS_DEPLOY_DIR)' : ''} does not exist: this host is not a blue/green deployment, so there is no serving container to bind the rehearsal to (the readiness gate has no checkout fallback)`)
  const currentFile = path.join(deployDir, 'current')
  let line: string
  try {
    line = deps.readFile(currentFile).split('\n')[0]!.trim()
  } catch (error) {
    throw new Error(`${currentFile} cannot be read (${(error as Error).message}); the slot serving this deployment is unknown`)
  }
  const [recorded, slot, ...rest] = line.split(/\s+/)
  if (rest.length > 0 || !recorded || !FULL_SHA.test(recorded) || (slot !== 'blue' && slot !== 'green')) throw new Error(`${currentFile} does not hold "<full sha> <blue|green>"`)
  const served = deps.headerSlot()
  if (served !== 'blue' && served !== 'green') throw new Error(`nginx does not report a serving slot (X-IMS-Slot is ${served === null ? 'unreadable' : JSON.stringify(served)}); the serving slot cannot be confirmed`)
  if (served !== slot) throw new Error(`nginx serves the ${served} slot but ${currentFile} names ${slot}: an earlier deploy was interrupted; let deploy.sh reconcile it (deploy/bin/lib.sh reconcile_state) before gating`)
  const name = `ims-${slot}`
  const inspect = (format: string): string => {
    try {
      return deps.docker(['inspect', '--format', format, name]).trim()
    } catch (error) {
      throw new Error(`docker could not inspect the serving container ${name} (${(error as Error).message.split('\n')[0]})`)
    }
  }
  if (inspect('{{.State.Running}}') !== 'true') throw new Error(`the serving container ${name} is not running`)
  const tag = inspect('{{.Config.Image}}').split(':').pop() ?? ''
  if (tag !== recorded) throw new Error(`the serving container ${name} runs image tag ${tag || 'none'}, but ${currentFile} records ${recorded}`)
  const exec = (file: string): string => {
    try {
      return deps.docker(['exec', name, 'cat', file])
    } catch (error) {
      throw new Error(`could not read ${file} from the serving container ${name} (${(error as Error).message.split('\n')[0]})`)
    }
  }
  let releaseText: string
  try { releaseText = exec('/app/RELEASE_SHA').trim() } catch (error) { throw new Error(`${(error as Error).message}; an image built before the release sha was baked in cannot be tied to a commit: redeploy a current image`) }
  if (!FULL_SHA.test(releaseText)) throw new Error('/app/RELEASE_SHA in the serving container does not hold a full commit sha')
  if (releaseText !== tag) throw new Error(`the serving container ${name} carries release ${releaseText} inside, but its image tag is ${tag}`)
  const buildId = cleanBuildId(exec('/app/.next/BUILD_ID'), `/app/.next/BUILD_ID in ${name}`)
  let env: Record<string, string>
  try {
    env = parseContainerEnv(inspect('{{json .Config.Env}}'))
  } catch (error) {
    throw new Error(`the environment of ${name} could not be read (${(error as Error).message})`)
  }
  return { artefact: { source: 'slot', slot, release: releaseText, buildId }, env }
}
