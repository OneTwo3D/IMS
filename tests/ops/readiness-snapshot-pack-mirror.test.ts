import assert from 'node:assert/strict'
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test, { after } from 'node:test'

import { PACK_DEFAULT_REPORT_DIR, PACK_REPORT_FILE_NAMES, PACK_RUN_ID_RE, accountGid, mirrorPackChain, packSourceDir, parseArgs } from '../../deploy/bin/readiness-snapshot.mjs'
import { PACK_MIRROR_STAMP_FILE, readNewestPackReport } from '../../lib/ops/readiness-gate-pack.ts'
import { PACK_EVIDENCE_FILE, PACK_LOCK_FILE, PACK_REPORT_JSON, PACK_REPORT_MARKDOWN } from '../../lib/reconciliation-pack/constants.ts'
import { publishSyntheticRun } from '../../lib/reconciliation-pack/harness.ts'
import { RUN_ID_RE } from '../../lib/reconciliation-pack/report.ts'
import { readPackChain } from '../../lib/reconciliation-pack/trend.ts'
import { APPLY_SYSTEM_ID, NOW, packPass } from '../helpers/readiness-gate-fixtures.ts'
import { scratchRoot } from '../helpers/scratch-root'

/**
 * THE ROOT-MADE MIRROR OF THE CONTAINER'S PACK CHAIN (deploy/bin/readiness-snapshot.mjs --pack-mirror). Docker and chown are injected so this runs
 * as a normal account; the ownership the real run gives (root:ims) is checked through the recorder.
 */

const bases: string[] = []
function scratch(): string {
  const dir = mkdtempSync(path.join(scratchRoot(), 'ims-pack-mirror-'))
  chmodSync(dir, 0o700)
  bases.push(dir)
  return dir
}
after(() => { for (const dir of bases) rmSync(dir, { recursive: true, force: true }) })

const SHA = 'b'.repeat(40)
const ENV = JSON.stringify(['PATH=/usr/bin', 'FILE_SCAN_MODE=disabled'])
const IMS_GID = 1234

/** A real chain, written by the real publisher (the "container" side). */
function makeSource(runs = 2): string {
  const dir = path.join(scratch(), 'src')
  for (let i = 0; i < runs; i += 1) {
    const result = publishSyntheticRun({ reportDir: dir, phase: 'P0', asOf: '2026-10-07', now: new Date(NOW.getTime() - (runs - i) * 3600_000), systemIdentifier: APPLY_SYSTEM_ID, items: { R3: packPass('R3'), R4: packPass('R4'), R15: packPass('R15') } })
    assert.ok(result.ok)
  }
  return dir
}

function setup(source: string, tamper: (copyDir: string) => void = () => undefined) {
  const base = scratch()
  const target = path.join(base, 'mirror')
  const calls: string[][] = []
  const chowns: Array<[string, number, number]> = []
  const deps = {
    docker: (args: string[]) => {
      calls.push(args)
      assert.equal(args[0], 'cp')
      cpSync(source, args[2]!, { recursive: true })
      tamper(args[2]!)
      return ''
    },
    chown: (file: string, uid: number, gid: number) => { chowns.push([file, uid, gid]) },
  }
  const run = (over: Partial<Parameters<typeof mirrorPackChain>[0]> = {}, now = NOW) => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target, imsGid: IMS_GID, ...over }, deps, now)
  return { base, target, calls, chowns, run }
}
const stagingLeft = (base: string) => readdirSync(base).filter((n) => n.startsWith('.pack-mirror-'))
const mode = (file: string) => lstatSync(file).mode & 0o777

test('the mirror: copies the chain with docker cp (no shell), sets 0750 dirs / 0640 files / 0640 stamp, chowns everything to root:ims', () => {
  const m = setup(makeSource())
  const result = m.run()
  assert.equal(result.runs, 2)
  assert.deepEqual(m.calls[0]!.slice(0, 2), ['cp', `ims-blue:${PACK_DEFAULT_REPORT_DIR}/.`])
  assert.equal(mode(m.target), 0o750)
  const runs = readdirSync(m.target).filter((n) => RUN_ID_RE.test(n))
  assert.equal(runs.length, 2)
  for (const run of runs) {
    assert.equal(mode(path.join(m.target, run)), 0o750)
    for (const file of [PACK_REPORT_JSON, PACK_REPORT_MARKDOWN, PACK_EVIDENCE_FILE]) assert.equal(mode(path.join(m.target, run, file)), 0o640, file)
  }
  assert.equal(mode(path.join(m.target, PACK_MIRROR_STAMP_FILE)), 0o640)
  assert.equal(m.chowns.length, 2 * 3 + 2 + 2, 'every file, run directory, the stamp and the top directory')
  assert.ok(m.chowns.every(([, uid, gid]) => uid === 0 && gid === IMS_GID))
  assert.deepEqual(stagingLeft(m.base), [])
})

test('the mirror: the stamp says when, which slot and release, and where from; the gate reads the mirror (a real published chain)', () => {
  const m = setup(makeSource())
  m.run()
  const stamp = JSON.parse(readFileSync(path.join(m.target, PACK_MIRROR_STAMP_FILE), 'utf8'))
  assert.deepEqual(stamp, { version: 1, copiedAt: NOW.toISOString(), slot: 'blue', release: SHA, sourceDir: PACK_DEFAULT_REPORT_DIR })
  // The real run leaves everything root-owned; a normal account cannot, so a private (0700) run directory stands in for root's 0750 here.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  if (!isRoot) for (const run of readdirSync(m.target).filter((n) => RUN_ID_RE.test(n))) chmodSync(path.join(m.target, run), 0o700)
  const chain = readPackChain(m.target)
  assert.ok(chain.ok, JSON.stringify(chain))
  if (chain.ok) assert.equal(chain.reports.length, 2)
  const read = readNewestPackReport(m.target, NOW, {})
  assert.ok('record' in read)
  if ('record' in read) assert.equal(read.record.sequence, 2)
})

test('the mirror: the pack\'s lock and claim files beside the runs are not copied on; an unpublished source is an empty mirror', () => {
  const source = makeSource(1)
  writeFileSync(path.join(source, PACK_LOCK_FILE), '{}', { mode: 0o600 })
  writeFileSync(path.join(source, '.seq-000000002'), 'x', { mode: 0o600 })
  const m = setup(source)
  m.run()
  assert.deepEqual(readdirSync(m.target).filter((n) => !RUN_ID_RE.test(n)), [PACK_MIRROR_STAMP_FILE])
  const empty = setup(source)
  const emptyRun = () => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: empty.target, imsGid: IMS_GID }, { docker: () => { throw new Error('Error response from daemon: Could not find the file /var/lib/x in container ims-blue') }, chown: () => undefined }, NOW)
  assert.equal(emptyRun().runs, 0)
  assert.deepEqual(readdirSync(empty.target), [PACK_MIRROR_STAMP_FILE])
  const broken = () => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: empty.target, imsGid: IMS_GID }, { docker: () => { throw new Error('Cannot connect to the Docker daemon') }, chown: () => undefined }, NOW)
  assert.throws(broken, /docker cp of the pack chain failed/)
})

test('the mirror REFUSES whole (and leaves no staging) on a planted symlink, extra name, hard link, directory depth, or a non-directory run id', () => {
  const cases: Array<[string, (copy: string) => void]> = [
    ['symlink as a report file', (copy) => { const run = readdirSync(copy).find((n) => RUN_ID_RE.test(n))!; const f = path.join(copy, run, PACK_EVIDENCE_FILE); rmSync(f); symlinkSync('/etc/passwd', f) }],
    ['extra file name in a run', (copy) => { const run = readdirSync(copy).find((n) => RUN_ID_RE.test(n))!; writeFileSync(path.join(copy, run, 'extra.txt'), 'x') }],
    ['nested directory in a run', (copy) => { const run = readdirSync(copy).find((n) => RUN_ID_RE.test(n))!; mkdirSync(path.join(copy, run, 'deeper')) }],
    ['a report name that is a directory', (copy) => { const run = readdirSync(copy).find((n) => RUN_ID_RE.test(n))!; const f = path.join(copy, run, PACK_REPORT_MARKDOWN); rmSync(f); mkdirSync(f) }],
    ['a run id that is a symlink', (copy) => { const run = readdirSync(copy).find((n) => RUN_ID_RE.test(n))!; symlinkSync('/etc', path.join(copy, '20990101T000000Z-aaaaaaaaaaaa')); void run }],
    ['a run id that is a file', (copy) => writeFileSync(path.join(copy, '20990101T000000Z-bbbbbbbbbbbb'), 'x')],
    ['a hard link', (copy) => { const runs = readdirSync(copy).filter((n) => RUN_ID_RE.test(n)); require_link(path.join(copy, runs[0]!, PACK_REPORT_JSON), path.join(copy, runs[1]!, PACK_REPORT_JSON)) }],
  ]
  for (const [name, tamper] of cases) {
    const m = setup(makeSource(), tamper)
    assert.throws(() => m.run(), /copied chain/, name)
    assert.deepEqual(stagingLeft(m.base), [], `${name}: staging removed`)
    assert.throws(() => lstatSync(m.target), /ENOENT/, `${name}: nothing published`)
  }
})
function require_link(from: string, to: string) {
  rmSync(to)
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (process.getBuiltinModule('node:fs') as typeof import('node:fs')).linkSync(from, to)
}

test('the mirror: the source directory comes from the container environment and must be a normalised absolute path under the state volume', () => {
  assert.equal(packSourceDir(ENV), PACK_DEFAULT_REPORT_DIR)
  assert.equal(packSourceDir(JSON.stringify(['RECONCILIATION_PACK_REPORT_DIR=/var/lib/onetwoinventory/other/reports'])), '/var/lib/onetwoinventory/other/reports')
  for (const bad of ['/etc', '/var/lib/onetwoinventory', '/var/lib/onetwoinventory/', '/var/lib/onetwoinventory/../../etc', '/var/lib/onetwoinventory/a/../b', '/var/lib/onetwoinventorx/y', 'relative/path', '/var/lib/onetwoinventory//x', '/var/lib/onetwoinventory/x/', '']) {
    assert.throws(() => packSourceDir(JSON.stringify([`RECONCILIATION_PACK_REPORT_DIR=${bad}`])), /normalised absolute path/, bad)
  }
  const m = setup(makeSource())
  assert.throws(() => m.run({ envJson: JSON.stringify(['RECONCILIATION_PACK_REPORT_DIR=/etc']) }), /normalised absolute path/)
  assert.deepEqual(m.calls, [], 'docker is never run for a refused path')
  assert.deepEqual(stagingLeft(m.base), [])
})

test('the mirror: a re-run swaps the old mirror out; a target that is a symlink or a file is never replaced', () => {
  const m = setup(makeSource(1))
  m.run({}, new Date(NOW.getTime() - 60_000))
  const first = JSON.parse(readFileSync(path.join(m.target, PACK_MIRROR_STAMP_FILE), 'utf8')).copiedAt
  writeFileSync(path.join(m.target, 'stale-marker'), 'x')
  m.run({}, NOW)
  assert.notEqual(JSON.parse(readFileSync(path.join(m.target, PACK_MIRROR_STAMP_FILE), 'utf8')).copiedAt, first)
  assert.throws(() => lstatSync(path.join(m.target, 'stale-marker')), /ENOENT/, 'the old mirror is gone, not merged')
  assert.deepEqual(stagingLeft(m.base), [])
  const link = setup(makeSource(1))
  symlinkSync(link.base, link.target)
  assert.throws(() => link.run(), /not a directory/)
  const file = setup(makeSource(1))
  writeFileSync(file.target, 'x')
  assert.throws(() => file.run(), /not a directory/)
  assert.equal(readFileSync(file.target, 'utf8'), 'x')
})

test('the mirror: a failed copy leaves the previous mirror in place', () => {
  const m = setup(makeSource(1))
  m.run()
  const before = readdirSync(m.target).sort()
  const bad = setup(makeSource(1), (copy) => writeFileSync(path.join(copy, readdirSync(copy).find((n) => RUN_ID_RE.test(n))!, 'extra'), 'x'))
  mkdirSync(bad.target)
  writeFileSync(path.join(bad.target, 'keep'), 'x')
  assert.throws(() => bad.run(), /copied chain/)
  assert.deepEqual(readdirSync(bad.target), ['keep'])
  assert.deepEqual(readdirSync(m.target).sort(), before)
})

test('helper arguments and accounts: strict parsing, the ims gid from passwd', () => {
  assert.deepEqual(parseArgs(['--out', '/x']), { out: '/x', mirror: undefined, account: 'ims' })
  assert.deepEqual(parseArgs(['--out', '/x', '--pack-mirror', '/m', '--pack-mirror-account', 'svc']), { out: '/x', mirror: '/m', account: 'svc' })
  for (const bad of [[], ['--out'], ['--pack-mirror', '/m'], ['--out', '/x', '--out', '/y'], ['--out', '/x', '--pack-mirror-account', 'svc'], ['--out', '/x', '--bogus', 'y'], ['--out', '/x', '--pack-mirror', '--out'], ['--out', '/x', 'extra']]) {
    assert.equal(parseArgs(bad), null, JSON.stringify(bad))
  }
  const passwd = 'root:x:0:0:root:/root:/bin/bash\nims:x:1001:1002::/home/ims:/bin/bash\n'
  assert.equal(accountGid(passwd, 'ims'), 1002)
  assert.throws(() => accountGid(passwd, 'nobody'), /does not exist/)
  assert.throws(() => accountGid('ims:x:1:abc::/:/bin/sh', 'ims'), /numeric group id/)
})

test('parity: the run-id pattern and file names inlined in the root-owned helper equal the pack\'s own', () => {
  assert.equal(PACK_RUN_ID_RE.source, RUN_ID_RE.source)
  assert.deepEqual([...PACK_REPORT_FILE_NAMES].sort(), [PACK_EVIDENCE_FILE, PACK_REPORT_JSON, PACK_REPORT_MARKDOWN].sort())
  assert.equal(PACK_DEFAULT_REPORT_DIR, '/var/lib/onetwoinventory/reconciliation-pack-reports')
  const source = readFileSync(path.join(process.cwd(), 'deploy/bin/readiness-snapshot.mjs'), 'utf8')
  const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1])
  assert.ok(imports.every((name) => name!.startsWith('node:')), 'still only Node built-ins')
  assert.match(readFileSync(path.join(process.cwd(), 'lib/ops/readiness-gate-pack.ts'), 'utf8'), /PACK_MIRROR_STAMP_FILE = 'MIRROR.json'/)
  assert.equal(PACK_MIRROR_STAMP_FILE, 'MIRROR.json')
})
