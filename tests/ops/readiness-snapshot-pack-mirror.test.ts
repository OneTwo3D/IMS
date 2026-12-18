import assert from 'node:assert/strict'
import { chmodSync, cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test, { after } from 'node:test'

import { PACK_DEFAULT_REPORT_DIR, PACK_REPORT_FILE_NAMES, PACK_RUN_ID_RE, PACK_TMP_NAME_RE, accountGid, mirrorPackChain, packSourceDir, parseArgs } from '../../deploy/bin/readiness-snapshot.mjs'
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
const ME = typeof process.getuid === 'function' ? process.getuid() : 0
/** The shared scratch root above the test directories is a sticky world-writable directory, which the helper rightly refuses; the directories this file makes are judged for real, everything above them is stood in for as root's 0755. */
const testLstat = (p: string) => (p.includes('ims-pack-mirror-') ? lstatSync(p) : { uid: 0, mode: 0o040755, isDirectory: () => true, isSymbolicLink: () => false })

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
    // The real run needs root-owned ancestors and a root-owned stamp; a normal account stands in for root here.
    rootUid: ME,
    ancestorUids: [ME, 0], lstat: testLstat,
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
  const emptyRun = () => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: empty.target, imsGid: IMS_GID }, { docker: () => { throw new Error('Error response from daemon: Could not find the file /var/lib/x in container ims-blue') }, chown: () => undefined, rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }, NOW)
  assert.equal(emptyRun().runs, 0)
  assert.deepEqual(readdirSync(empty.target), [PACK_MIRROR_STAMP_FILE])
  const broken = () => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: empty.target, imsGid: IMS_GID }, { docker: () => { throw new Error('Cannot connect to the Docker daemon') }, chown: () => undefined, rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }, NOW)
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
  linkSync(from, to)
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
  mkdirSync(path.join(m.target, '20200101T000000Z-aaaaaaaaaaaa'))
  m.run({}, NOW)
  assert.notEqual(JSON.parse(readFileSync(path.join(m.target, PACK_MIRROR_STAMP_FILE), 'utf8')).copiedAt, first)
  assert.throws(() => lstatSync(path.join(m.target, '20200101T000000Z-aaaaaaaaaaaa')), /ENOENT/, 'the old mirror is gone, not merged')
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
  writeFileSync(path.join(bad.target, 'MIRROR.json'), 'previous')
  assert.throws(() => bad.run(), /copied chain/)
  assert.deepEqual(readdirSync(bad.target), ['MIRROR.json'])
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

test('the mirror NEVER replaces a directory that is not empty or a previous mirror, and leaves it untouched', () => {
  const m = setup(makeSource(1))
  mkdirSync(m.target)
  writeFileSync(path.join(m.target, 'deployment.json'), 'precious')
  assert.throws(() => m.run(), /not empty and not a previous pack mirror/)
  assert.deepEqual(readdirSync(m.target), ['deployment.json'])
  assert.equal(readFileSync(path.join(m.target, 'deployment.json'), 'utf8'), 'precious')
  assert.deepEqual(m.calls, [], 'docker never ran')
  assert.deepEqual(stagingLeft(m.base), [])
  // a run-id name that is a file, a symlinked stamp, a stamp with a second link, a stamp owned by another account: all refused
  const cases: Array<[string, (dir: string) => void, Partial<Parameters<typeof mirrorPackChain>[2]>?]> = [
    ['run id that is a file', (dir) => writeFileSync(path.join(dir, '20200101T000000Z-aaaaaaaaaaaa'), 'x')],
    ['stamp that is a symlink', (dir) => symlinkSync('/etc/hostname', path.join(dir, 'MIRROR.json'))],
    ['stamp with two links', (dir) => { writeFileSync(path.join(dir, 'MIRROR.json'), 'x'); linkSync(path.join(dir, 'MIRROR.json'), path.join(dir, 'other-name')) }],
  ]
  for (const [name, prepare] of cases) {
    const c = setup(makeSource(1))
    mkdirSync(c.target)
    prepare(c.target)
    const before = readdirSync(c.target).sort()
    assert.throws(() => c.run(), /not empty|MIRROR\.json|not a directory/, name)
    assert.deepEqual(readdirSync(c.target).sort(), before, name)
  }
  const foreign = setup(makeSource(1))
  mkdirSync(foreign.target)
  writeFileSync(path.join(foreign.target, 'MIRROR.json'), 'x')
  assert.throws(() => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: foreign.target, imsGid: IMS_GID }, { docker: () => '', chown: () => undefined, rootUid: ME + 1, ancestorUids: [ME, 0], lstat: testLstat }, NOW), /not a root-owned single-link|not a root-owned directory/)
  const empty = setup(makeSource(1))
  mkdirSync(empty.target)
  assert.equal(empty.run().runs, 1, 'an empty directory may be replaced')
})

test('the mirror refuses a target that equals or contains the snapshot file, or lies inside it', () => {
  const m = setup(makeSource(1))
  const out = path.join(m.base, 'deployment.json')
  assert.throws(() => m.run({ target: m.base, outFile: out }), /equals, contains or lies inside/)
  assert.throws(() => m.run({ target: path.dirname(out), outFile: out }), /equals, contains or lies inside/)
  assert.throws(() => m.run({ target: out, outFile: out }), /equals, contains or lies inside/)
  assert.throws(() => m.run({ target: path.join(out, 'sub'), outFile: out }), /equals, contains or lies inside/)
  assert.deepEqual(m.calls, [])
  assert.deepEqual(readdirSync(m.base), [])
  assert.equal(m.run({ outFile: out }).runs, 1, 'a sibling target is fine')
})

test('the mirror refuses a parent that is not root-controlled, touching nothing (stale staging is removed only after that check)', () => {
  const m = setup(makeSource(1))
  const stale = path.join(m.base, '.pack-mirror-0123456789abcdef')
  mkdirSync(stale)
  const untrusted = () => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: m.target, imsGid: IMS_GID }, { docker: () => '', chown: () => undefined, rootUid: ME, ancestorUids: [] }, NOW)
  assert.throws(untrusted, /not root-controlled/)
  assert.ok(lstatSync(stale).isDirectory(), 'refused before any cleanup')
  chmodSync(m.base, 0o777)
  assert.throws(() => m.run(), /writable by group or others/)
  chmodSync(m.base, 0o700)
  m.run()
  assert.deepEqual(stagingLeft(m.base), [], 'the stale staging directory of an interrupted run is removed once the location is trusted')
})

test('the mirror drops the pack\'s leftover temporary files and unpublished run directories instead of refusing, and the reader agrees', () => {
  const source = makeSource(2)
  const [first, second] = readdirSync(source).filter((n) => RUN_ID_RE.test(n)).sort()
  writeFileSync(path.join(source, first!, `.${PACK_EVIDENCE_FILE}.0123456789ab.tmp`), 'half')
  writeFileSync(path.join(source, first!, `.${PACK_REPORT_JSON}.0123456789ab.tmp`), 'half')
  const unpublished = path.join(source, '20990101T000000Z-cccccccccccc')
  mkdirSync(unpublished, { mode: 0o700 })
  writeFileSync(path.join(unpublished, PACK_REPORT_MARKDOWN), 'x')
  // a JSON mid-commit: linked to its temporary name (two links) until the temporary is unlinked
  linkSync(path.join(source, second!, PACK_REPORT_JSON), path.join(source, second!, `.${PACK_REPORT_JSON}.aaaaaaaaaaaa.tmp`))
  const before = readPackChain(source)
  assert.ok(before.ok)
  const m = setup(source)
  m.run()
  const runs = readdirSync(m.target).filter((n) => RUN_ID_RE.test(n)).sort()
  assert.deepEqual(runs, [first, second], 'the unpublished run is not mirrored')
  assert.deepEqual(readdirSync(path.join(m.target, first!)).sort(), [PACK_EVIDENCE_FILE, PACK_REPORT_JSON, PACK_REPORT_MARKDOWN].sort())
  if (ME !== 0) for (const run of runs) chmodSync(path.join(m.target, run), 0o700)
  const after = readPackChain(m.target)
  assert.ok(after.ok, JSON.stringify(after))
  if (after.ok && before.ok) assert.deepEqual(after.reports.map((r) => r.sha256), before.reports.map((r) => r.sha256))
  assert.ok(PACK_TMP_NAME_RE.test(`.evidence.jsonl.0123456789ab.tmp`) && !PACK_TMP_NAME_RE.test('.evidence.jsonl.xyz.tmp') && !PACK_TMP_NAME_RE.test('evidence.jsonl.0123456789ab.tmp'))
})

test('with the DEFAULT trust (root only), an account-owned parent, a sticky world-writable root-owned parent and a group-writable one are all refused', () => {
  const m = setup(makeSource(1))
  const defaults = { docker: () => '', chown: () => undefined }
  const make = () => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: m.target, imsGid: IMS_GID }, { ...defaults, ...(arguments_ ?? {}) }, NOW)
  let arguments_: Record<string, unknown> | undefined
  if (ME !== 0) assert.throws(make, /not owned by root/, 'a real parent owned by this (non-root) account')
  const stat = (mode: number, uid = 0) => () => ({ uid, mode: 0o040000 | mode, isDirectory: () => true, isSymbolicLink: () => false })
  arguments_ = { lstat: stat(0o41777) }
  assert.throws(make, /writable by group or others/, 'root-owned sticky /tmp-style parent')
  arguments_ = { lstat: stat(0o40775) }
  assert.throws(make, /writable by group or others/)
  arguments_ = { lstat: stat(0o40755, 1001) }
  assert.throws(make, /not owned by root/)
  assert.deepEqual(m.calls, [])
  assert.deepEqual(stagingLeft(m.base), [])
})

test('the mirror target must itself be root-owned, hold the stamp when it is not empty, and keep only root-owned run directories', () => {
  const m = setup(makeSource(1))
  mkdirSync(m.target)
  mkdirSync(path.join(m.target, '20200101T000000Z-aaaaaaaaaaaa'))
  assert.throws(() => m.run(), /it has no MIRROR\.json/, 'run directories alone are not a previous mirror')
  const other = setup(makeSource(1))
  mkdirSync(other.target)
  writeFileSync(path.join(other.target, 'MIRROR.json'), 'x')
  mkdirSync(path.join(other.target, '20200101T000000Z-aaaaaaaaaaaa'))
  assert.equal(other.run().runs, 1, 'stamp plus run directories is a previous mirror')
  const foreign = setup(makeSource(1))
  mkdirSync(foreign.target)
  writeFileSync(path.join(foreign.target, 'MIRROR.json'), 'x')
  mkdirSync(path.join(foreign.target, '20200101T000000Z-aaaaaaaaaaaa'))
  const asOther = () => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: foreign.target, imsGid: IMS_GID }, { docker: () => '', chown: () => undefined, rootUid: ME + 1, ancestorUids: [ME, 0], lstat: testLstat }, NOW)
  assert.throws(asOther, /not a root-owned directory|not a root-owned single-link/)
  const stale = setup(makeSource(1))
  const leftover = path.join(stale.base, '.pack-mirror-0123456789abcdef')
  mkdirSync(leftover)
  mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: stale.target, imsGid: IMS_GID }, { docker: () => '', chown: () => undefined, rootUid: ME + 1, ancestorUids: [ME, 0], lstat: testLstat }, NOW)
  assert.ok(lstatSync(leftover).isDirectory(), 'a stale entry not owned by root is not removed')
})
