/**
 * WHICH BUILT ARTEFACT IS THIS? The `.next/BUILD_ID` of the build the deployment really runs, recorded by the fresh-install rehearsal and
 * required to match by the readiness gate.
 *
 * WHERE THE ID LIVES. Production deploys as two blue/green containers (deploy/bin/deploy.sh): the Dockerfile's build stage runs `next build`
 * inside the image, so the ID exists only inside the image, at /app/.next/BUILD_ID of the running slot (the standalone output copies it), and
 * never in the git checkout. `deploy/current` (`<sha> <slot>`) names the slot nginx serves. So, in this order:
 *   1. deploy/current names a slot -> `docker exec ims-<slot> cat /app/.next/BUILD_ID` (source `slot`). A recorded slot that is not running,
 *      or whose container cannot be read, is an error: the identity is never guessed from the other slot or from the checkout.
 *   2. no deploy directory at all (a git-checkout install built by update.sh or install-stage-service.sh) -> `<checkout>/.next/BUILD_ID`
 *      (source `checkout`). A host with a deploy directory never falls back to the checkout.
 * A reader that cannot say throws; the rehearsal then records null (the gate refuses such a report) and the gate reports unreadable.
 *
 * No shell: docker is run with an argument vector and a two-variable environment; read-only commands only.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export type ArtefactIdentity = {
  source: 'slot' | 'checkout'
  /** `blue` or `green` for source `slot`; null for `checkout`. */
  slot: 'blue' | 'green' | null
  /** The release sha deploy/current recorded for the slot; null for `checkout`. Informational: the comparison is on buildId. */
  release: string | null
  buildId: string
}

const BUILD_ID = /^[A-Za-z0-9_-]{4,64}$/
const SHA = /^[0-9a-f]{7,64}$/

export function isArtefactIdentity(value: unknown): value is ArtefactIdentity {
  const v = value as Partial<ArtefactIdentity> | null
  if (v === null || typeof v !== 'object') return false
  if (typeof v.buildId !== 'string' || !BUILD_ID.test(v.buildId)) return false
  if (v.source === 'checkout') return v.slot === null && v.release === null
  return v.source === 'slot' && (v.slot === 'blue' || v.slot === 'green') && (v.release === null || (typeof v.release === 'string' && SHA.test(v.release)))
}

export const ARTEFACT_IDENTITY_TEXT = {
  absent: 'the rehearsal report carries no build artefact identity (.next/BUILD_ID), so it cannot be tied to the deployed build; run `npm run rehearse:first-install` while the build to be gated is deployed',
  malformed: 'the rehearsal report carries a build artefact identity this gate cannot read, so it cannot be tied to the deployed build',
  gateUnreadable: 'the build artefact identity (.next/BUILD_ID) of the deployment could not be read',
  mismatch: (report: ArtefactIdentity, gate: ArtefactIdentity) => `the rehearsal ran against build artefact ${describeArtefact(report)}, not the deployed ${describeArtefact(gate)}; run \`npm run rehearse:first-install\` again while the build to be gated is deployed`,
} as const

export function describeArtefact(id: ArtefactIdentity): string {
  return id.source === 'slot' ? `${id.buildId} (slot ${id.slot}${id.release ? `, release ${id.release}` : ''})` : `${id.buildId} (checkout .next)`
}

export type ArtefactComparison = { ok: true } | { ok: false; kind: 'absent' | 'malformed' | 'mismatch'; message: string }

/**
 * The one comparison. The build id is what is compared; a different slot name with the same id is the same artefact (a rollback or a swap of
 * slots does not change what was built), a different id is a different build.
 */
export function compareArtefactIdentity(report: unknown, gate: ArtefactIdentity): ArtefactComparison {
  if (report === undefined || report === null) return { ok: false, kind: 'absent', message: ARTEFACT_IDENTITY_TEXT.absent }
  if (!isArtefactIdentity(report)) return { ok: false, kind: 'malformed', message: ARTEFACT_IDENTITY_TEXT.malformed }
  if (report.buildId !== gate.buildId) return { ok: false, kind: 'mismatch', message: ARTEFACT_IDENTITY_TEXT.mismatch(report, gate) }
  return { ok: true }
}

export type ArtefactDeps = {
  /** Reads a small text file; throws ENOENT when absent. */
  readFile: (file: string) => string
  exists: (file: string) => boolean
  /** Runs docker with this argument vector and returns stdout; throws on a non-zero exit. */
  docker: (args: string[]) => string
}

export const IN_IMAGE_BUILD_ID = '/app/.next/BUILD_ID'

export function defaultArtefactDeps(): ArtefactDeps {
  return {
    readFile: (file) => readFileSync(file, 'utf8'),
    exists: (file) => existsSync(file),
    docker: (args) => execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' } as unknown as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  }
}

function cleanBuildId(raw: string, where: string): string {
  const id = raw.trim()
  if (!BUILD_ID.test(id)) throw new Error(`${where} does not hold a build id`)
  return id
}

/** Throws when the identity cannot be read. `deployDir` is IMS_DEPLOY_DIR (default /srv/ims/deploy), `repoRoot` the checkout. */
export function readArtefactIdentity(opts: { repoRoot: string; deployDir?: string }, deps: ArtefactDeps = defaultArtefactDeps()): ArtefactIdentity {
  const deployDir = opts.deployDir ?? process.env.IMS_DEPLOY_DIR ?? '/srv/ims/deploy'
  if (deps.exists(deployDir)) {
    const currentFile = path.join(deployDir, 'current')
    let line: string
    try {
      line = deps.readFile(currentFile).split('\n')[0]!.trim()
    } catch (error) {
      throw new Error(`${currentFile} cannot be read (${(error as Error).message}); the slot serving this deployment is unknown`)
    }
    const [release, slot, ...rest] = line.split(/\s+/)
    if (rest.length > 0 || !release || !SHA.test(release) || (slot !== 'blue' && slot !== 'green')) throw new Error(`${currentFile} does not hold "<sha> <blue|green>"`)
    let out: string
    try {
      out = deps.docker(['exec', `ims-${slot}`, 'cat', IN_IMAGE_BUILD_ID])
    } catch (error) {
      throw new Error(`could not read ${IN_IMAGE_BUILD_ID} from the running container ims-${slot} that ${currentFile} names (${(error as Error).message.split('\n')[0]})`)
    }
    return { source: 'slot', slot, release, buildId: cleanBuildId(out, `${IN_IMAGE_BUILD_ID} in ims-${slot}`) }
  }
  const file = path.join(opts.repoRoot, '.next', 'BUILD_ID')
  let text: string
  try {
    text = deps.readFile(file)
  } catch (error) {
    throw new Error(`no deploy directory ${deployDir} and ${file} cannot be read (${(error as Error).message}); there is no built artefact to identify`)
  }
  return { source: 'checkout', slot: null, release: null, buildId: cleanBuildId(text, file) }
}
