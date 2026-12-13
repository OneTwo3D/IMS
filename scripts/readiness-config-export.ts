#!/usr/bin/env tsx
/**
 * READINESS CONFIG EXPORT (npm run readiness:config-export -- --out <file>), run as ROOT on the deploy host.
 *
 * Writes the listed non-secret configuration keys (CONFIG_IDENTITY_KEYS) of the SERVING container's own environment to <file>, owned by root,
 * mode 0644 (set explicitly, whatever the umask), so that `npm run rehearse:first-install -- --config-file <file>` (a non-root account that
 * cannot read /etc/ims/ims.env or run docker) can digest it. The rehearsal accepts the file only if root owns it and nobody else can write it.
 * Nothing but the listed keys is read out of the container's environment or written; secrets never reach this script's output.
 *
 * A re-run replaces the file: it is written under a temporary name in the same directory (O_EXCL, no symlink followed), fchmod'd, fsynced and
 * renamed over <file>. There is no checkout fallback: a host without a blue/green deployment is refused.
 */
import { closeSync, constants as fsConstants, fchmodSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import path from 'node:path'

import { readServedDeployment } from '../lib/ops/artefact-identity.ts'
import { renderConfigFile } from '../lib/ops/config-identity.ts'

function main(argv: string[]): number {
  const at = argv.indexOf('--out')
  const out = at >= 0 ? argv[at + 1] : undefined
  if (argv.length !== 2 || at !== 0 || !out || out.startsWith('--')) { console.error('Usage: npm run readiness:config-export -- --out <file>'); return 2 }
  if (typeof process.getuid === 'function' && process.getuid() !== 0) { console.error('Refusing: run as root (docker and the serving container are needed, and the file must be root-owned).'); return 2 }
  const target = path.resolve(out)
  try {
    const existing = lstatSync(target)
    if (!existing.isFile()) { console.error(`Refusing: ${target} exists and is not a regular file (a symlink or directory is never replaced).`); return 2 }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { console.error(`Refusing: cannot inspect ${target} (${(error as NodeJS.ErrnoException).code ?? 'error'}).`); return 2 }
  }
  let served
  try { served = readServedDeployment() } catch (error) { console.error(`Refusing: ${error instanceof Error ? error.message : String(error)}`); return 1 }
  const temp = `${target}.tmp-${process.pid}`
  let fd: number | null = null
  try {
    fd = openSync(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
    writeSync(fd, renderConfigFile(served.env))
    fchmodSync(fd, 0o644)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(temp, target)
  } catch (error) {
    if (fd !== null) closeSync(fd)
    try { unlinkSync(temp) } catch { /* the temporary name may not exist */ }
    console.error(`Refusing: could not write ${target} (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : 'error')}).`)
    return 1
  }
  console.error(`Wrote ${Object.keys(served.env).length} listed configuration keys of the serving container (slot ${served.artefact.slot}, release ${served.artefact.release}) to ${target}`)
  return 0
}
process.exitCode = main(process.argv.slice(2))
