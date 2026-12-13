/**
 * WHICH DEPLOYED BUILD IS SERVING, AND WITH WHAT CONFIGURATION? The readiness gate and the rehearsal learn it from a SNAPSHOT FILE that root wrote.
 *
 * WHY A SNAPSHOT. Reading the serving container needs root (docker) and this host's nginx, but the IMS checkout is writable by the `ims` account:
 * root must never run code from it (that would let `ims` become root). So the root-only reads live in `deploy/bin/readiness-snapshot.mjs`, a
 * standalone script with no imports from this repository that host-bootstrap.sh installs root-owned next to deploy.sh
 * (/usr/local/lib/ims-deploy/). It finds the served slot as deploy.sh does (the X-IMS-Slot header must agree with deploy/current; the container
 * must be running; its image tag, /app/RELEASE_SHA and deploy/current must be one sha), reads /app/.next/BUILD_ID, and filters the container's
 * `docker inspect` environment to the listed non-secret keys. It writes the result as JSON. Everything in THIS repository, the gate, the
 * rehearsal and the tests, runs as `ims` (or CI) and only READS that file, and only if root owns it and nobody else can write it. There is no checkout fallback.
 *
 * The snapshot is a point-in-time statement, so it is refused when older than SNAPSHOT_MAX_AGE_MS or dated in the future.
 */

import { readTrustedRegularFile } from '@/lib/ops/published-report'

export type ArtefactIdentity = {
  source: 'slot'
  slot: 'blue' | 'green'
  /** The full release sha baked into the serving image (/app/RELEASE_SHA). */
  release: string
  buildId: string
}

/** The serving deployment: its identity and the listed (non-secret) keys of its environment. */
export type ServedDeployment = { artefact: ArtefactIdentity; env: Record<string, string> }

export const SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1000
export const SNAPSHOT_SKEW_MS = 2 * 60 * 1000
export const DEFAULT_SNAPSHOT_FILE = '/var/tmp/ims-readiness-deployment.json'
const MAX_SNAPSHOT_BYTES = 64 * 1024
const BUILD_ID = /^[A-Za-z0-9_-]{4,64}$/
const FULL_SHA = /^[0-9a-f]{40}$/

export function describeArtefact(id: ArtefactIdentity): string {
  return `${id.buildId} (slot ${id.slot}, release ${id.release})`
}

export const ARTEFACT_IDENTITY_TEXT = {
  gateUnreadable: 'the deployed build (release, .next/BUILD_ID, environment) could not be read',
  releaseMismatch: (reportCommit: string, release: string) => `the rehearsal was run on source commit ${reportCommit}, but the serving container was built from release ${release}; run the rehearsal on the commit that is deployed (or deploy the commit that was rehearsed)`,
} as const

/** The one release comparison. Null when it holds; otherwise the operator message naming both shas. */
export function compareRelease(reportCommit: string | undefined, artefact: ArtefactIdentity): string | null {
  if (typeof reportCommit !== 'string' || !FULL_SHA.test(reportCommit)) return ARTEFACT_IDENTITY_TEXT.releaseMismatch(String(reportCommit), artefact.release)
  return reportCommit === artefact.release ? null : ARTEFACT_IDENTITY_TEXT.releaseMismatch(reportCommit, artefact.release)
}

/** Validates a parsed snapshot. Throws with the reason. */
export function parseSnapshot(parsed: unknown, now: Date): ServedDeployment {
  const v = parsed as Record<string, unknown> | null
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('the deployment snapshot is not a JSON object')
  if (v.version !== 1) throw new Error(`the deployment snapshot has version ${JSON.stringify(v.version)}, not 1`)
  if (v.slot !== 'blue' && v.slot !== 'green') throw new Error('the deployment snapshot names no serving slot')
  if (typeof v.release !== 'string' || !FULL_SHA.test(v.release)) throw new Error('the deployment snapshot holds no full release sha')
  if (typeof v.buildId !== 'string' || !BUILD_ID.test(v.buildId)) throw new Error('the deployment snapshot holds no build id')
  const env = v.env as Record<string, unknown> | null
  if (env === null || typeof env !== 'object' || Array.isArray(env) || !Object.values(env).every((value) => typeof value === 'string')) throw new Error('the deployment snapshot environment is not a map of strings')
  const at = typeof v.generatedAt === 'string' ? Date.parse(v.generatedAt) : Number.NaN
  if (!Number.isFinite(at)) throw new Error('the deployment snapshot has no readable generatedAt')
  const age = now.getTime() - at
  if (age < -SNAPSHOT_SKEW_MS) throw new Error(`the deployment snapshot claims to be from the future (${String(v.generatedAt)})`)
  if (age > SNAPSHOT_MAX_AGE_MS) throw new Error(`the deployment snapshot is ${Math.round(age / 60000)} minutes old (limit ${SNAPSHOT_MAX_AGE_MS / 60000}); run readiness-snapshot.mjs as root again`)
  return { artefact: { source: 'slot', slot: v.slot, release: v.release, buildId: v.buildId }, env: env as Record<string, string> }
}

/** Reads the root-written snapshot. Only a file root owns, that group and others cannot write, in root-only ancestors, is believed. Throws when it cannot be used. */
export function readDeploymentSnapshot(file: string, now: Date = new Date()): ServedDeployment {
  let text: string
  try {
    text = readTrustedRegularFile(file, MAX_SNAPSHOT_BYTES, { allowedUids: [0], refuseHardlinks: true })
  } catch (error) {
    throw new Error(`the deployment snapshot ${file} was not used: ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'it does not exist; run /usr/local/lib/ims-deploy/readiness-snapshot.mjs --out <file> as root' : (error as Error).message}`)
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error(`the deployment snapshot ${file} is not valid JSON`) }
  return parseSnapshot(parsed, now)
}
