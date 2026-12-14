/**
 * HOW THE GATE (run as `ims`) GETS ITS DATABASE_URL WITHOUT A SECRET ON A COMMAND LINE. `ims` cannot read /etc/ims/ims.env (root only) and the file
 * must never be shell-sourced. Root READS the source and `ims` WRITES ONE line, `DATABASE_URL=<value>`, to a file it owns with mode 0600, so root never
 * opens a path in an ims-writable directory (a symlink swap there would redirect root's write):
 * `grep -m1 '^DATABASE_URL=' /etc/ims/ims.env | runuser -u ims -- sh -c 'umask 077; cat > ~/readiness-db.env'` (docker `--env-file` semantics: the
 * value is everything after the first `=`, literal: no quotes, no expansion), and `npm run readiness:gate -- --database-url-file <file>` reads it.
 * The file is only believed if the running account or root owns it and group and others cannot write it (and no one else can read it: a
 * credential), through the same trusted read as every other input of the gate. Errors name the file and the problem, never the value.
 */

import { fstatSync, openSync, closeSync, constants as fsConstants } from 'node:fs'

import { readTrustedRegularFile } from '@/lib/ops/published-report'

const MAX_BYTES = 8 * 1024

export type DatabaseUrlFileResult = { ok: true; url: string } | { ok: false; reason: string }

export function readDatabaseUrlFile(file: string): DatabaseUrlFileResult {
  try {
    const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    try {
      const mode = fstatSync(fd).mode
      if ((mode & 0o077) !== 0) return { ok: false, reason: `${file} is readable or writable by group or others; it holds a credential and must be mode 0600` }
    } finally {
      closeSync(fd)
    }
    const text = readTrustedRegularFile(file, MAX_BYTES)
    const lines = text.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'))
    if (lines.length !== 1 || !lines[0]!.startsWith('DATABASE_URL=')) return { ok: false, reason: `${file} must hold exactly one line, DATABASE_URL=<value> (literal, no quotes), and nothing else` }
    const url = lines[0]!.slice('DATABASE_URL='.length)
    if (!/^postgres(ql)?:\/\//.test(url)) return { ok: false, reason: `${file} does not hold a postgresql:// URL` }
    return { ok: true, url }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ok: false, reason: code ? `${file} could not be read (${code})` : `${file} was not used: ${error instanceof Error ? error.message : 'unreadable'}` }
  }
}
