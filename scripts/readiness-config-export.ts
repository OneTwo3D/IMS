#!/usr/bin/env tsx
/**
 * READINESS CONFIG EXPORT (npm run readiness:config-export -- --out <file>), run as ROOT on the deploy host.
 *
 * Writes the listed non-secret configuration keys (CONFIG_IDENTITY_KEYS) of the SERVING container's own environment to <file>, owned by root,
 * mode 0644, so that `npm run rehearse:first-install -- --config-file <file>` (a non-root account that cannot read /etc/ims/ims.env or run
 * docker) can digest the deployed configuration. The rehearsal accepts the file only if root owns it and nobody else can write it. Nothing but
 * the listed keys is read out of the container's environment or written; secrets never reach this script's output. The file must not exist.
 */
import { closeSync, constants as fsConstants, fsyncSync, openSync, writeSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readServedDeployment } from '../lib/ops/artefact-identity.ts'
import { renderConfigFile } from '../lib/ops/config-identity.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function main(argv: string[]): number {
  const at = argv.indexOf('--out')
  const out = at >= 0 ? argv[at + 1] : undefined
  if (argv.length !== 2 || at !== 0 || !out || out.startsWith('--')) { console.error('Usage: npm run readiness:config-export -- --out <file>'); return 2 }
  if (typeof process.getuid === 'function' && process.getuid() !== 0) { console.error('Refusing: run as root (docker and the serving container are needed, and the file must be root-owned).'); return 2 }
  let served
  try { served = readServedDeployment({ repoRoot: REPO_ROOT }) } catch (error) { console.error(`Refusing: ${error instanceof Error ? error.message : String(error)}`); return 1 }
  const fd = openSync(path.resolve(out), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o644)
  try { writeSync(fd, renderConfigFile(served.env)); fsyncSync(fd) } finally { closeSync(fd) }
  console.error(`Wrote ${Object.keys(served.env).length} listed configuration keys of the serving container (${served.artefact.slot ?? 'checkout'}) to ${path.resolve(out)}`)
  return 0
}
process.exitCode = main(process.argv.slice(2))
