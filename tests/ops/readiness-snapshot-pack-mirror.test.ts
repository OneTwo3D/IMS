import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, lchownSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, lutimesSync, utimesSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import test, { after } from 'node:test'

import { LOCK_LEFTOVER_MIN_AGE_MS, LOCK_LEFTOVER_RE, PACK_DEFAULT_REPORT_DIR, PACK_MIRROR_MAX_BYTES, PACK_REPORT_FILE_NAMES, PACK_RUN_ID_RE, PACK_TMP_NAME_RE, PACK_MIRROR_LOCK_FILE, PACK_MIRROR_MAX_ENTRIES, STALE_STAGING_MIN_AGE_MS, STALE_STAGING_RE, accountGid, acquireMirrorLock, assertCopyWithinCaps, describeInvalidation, invalidateMirror, main, mirrorPackChain, packMirrorCaps, packSourceDir, parseArgs } from '../../deploy/bin/readiness-snapshot.mjs'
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

/** What `docker exec` answers about the source directory; `exit1` is the command's own exit status 1 (empty stderr), as `test -e` gives for a path that is not there. */
type SourceFacts = { exists?: boolean; isDir?: boolean; resolved?: string; kib?: number }
function dockerStatus1(): Error { return Object.assign(new Error('Command failed: docker exec'), { status: 1, stderr: '' }) }
function execAnswer(args: string[], facts: SourceFacts = {}): string {
  const [, , cmd, ...rest] = args
  const dir = rest[rest.length - 1]!
  if (cmd === 'test') {
    if (rest[0] === '-e' && facts.exists === false) throw dockerStatus1()
    if (rest[0] === '-d' && facts.isDir === false) throw dockerStatus1()
    return ''
  }
  if (cmd === 'readlink') return `${facts.resolved ?? dir}\n`
  if (cmd === 'du') return `${facts.kib ?? 4}\t${dir}\n`
  throw new Error(`unexpected docker exec ${cmd}`)
}

function setup(source: string, tamper: (copyDir: string) => void = () => undefined, facts: SourceFacts = {}, extra: Record<string, unknown> = {}) {
  const base = scratch()
  const target = path.join(base, 'mirror')
  const calls: string[][] = []
  const chowns: Array<[string, number, number]> = []
  const copyOptions: unknown[] = []
  const deps = {
    docker: (args: string[], opts?: { timeoutMs?: number }) => {
      calls.push(args)
      if (args[0] === 'exec') return execAnswer(args, facts)
      assert.equal(args[0], 'cp')
      copyOptions.push(opts)
      cpSync(source, args[2]!, { recursive: true })
      tamper(args[2]!)
      return ''
    },
    chown: (file: string, uid: number, gid: number) => { chowns.push([file, uid, gid]) },
    // The real run needs root-owned ancestors and a root-owned stamp; a normal account stands in for root here.
    rootUid: ME,
    ancestorUids: [ME, 0], lstat: testLstat,
    ...extra,
  }
  const run = (over: Partial<Parameters<typeof mirrorPackChain>[0]> = {}, now = NOW) => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target, imsGid: IMS_GID, ...over }, deps, now)
  return { base, target, calls, chowns, copyOptions, run, deps }
}
/** Makes a leftover directory older than the helper's staleness limit relative to NOW (the tests run on a fixed clock; the file's real mtime is later). */
const agedOver = (dir: string) => { const old = new Date(NOW.getTime() - 3600_000); utimesSync(dir, old, old) }
const stagingLeft = (base: string) => readdirSync(base).filter((n) => n.startsWith('.pack-mirror-'))
/** Makes the lock's debris older than ITS window (six hours, wider than the staging directories') relative to NOW. */
const debrisAged = (file: string, link = false) => { const old = new Date(NOW.getTime() - LOCK_LEFTOVER_MIN_AGE_MS - 3600_000); if (link) lutimesSync(file, old, old); else utimesSync(file, old, old) }
const mode = (file: string) => lstatSync(file).mode & 0o777

test('the mirror: copies the chain with docker cp (no shell), sets 0750 dirs / 0640 files / 0640 stamp, chowns everything to root:ims', () => {
  const m = setup(makeSource())
  const result = m.run()
  assert.equal(result.runs, 2)
  assert.deepEqual(m.calls.find((c) => c[0] === 'cp')!.slice(0, 2), ['cp', `ims-blue:${PACK_DEFAULT_REPORT_DIR}/.`])
  assert.ok(m.copyOptions.every((o) => (o as { timeoutMs: number }).timeoutMs > 30_000), 'the copy has its own, longer timeout')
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
  for (const run of readdirSync(m.target).filter((n) => RUN_ID_RE.test(n))) chmodSync(path.join(m.target, run), 0o700)
  const chain = readPackChain(m.target)
  assert.ok(chain.ok, JSON.stringify(chain))
  if (chain.ok) assert.equal(chain.reports.length, 2)
  const read = readNewestPackReport(m.target, NOW, {})
  assert.ok('record' in read)
  if ('record' in read) assert.equal(read.record.sequence, 2)
})

test('the mirror: the pack\'s lock and claim files beside the runs are not copied on; an unpublished source is an empty mirror', () => {
  const source = makeSource(1)
  writeFileSync(path.join(source, '.run.lock.reclaim'), '{}', { mode: 0o600 })
  writeFileSync(path.join(source, '.seq-000000002'), 'x', { mode: 0o600 })
  const m = setup(source)
  m.run()
  assert.deepEqual(readdirSync(m.target).filter((n) => !RUN_ID_RE.test(n)), [PACK_MIRROR_STAMP_FILE])
  const empty = setup(source)
  const withDocker = (docker: (args: string[]) => string) => () => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: empty.target, imsGid: IMS_GID }, { docker, chown: () => undefined, rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }, NOW)
  // Only the explicit existence test (the command's own exit status 1) makes an empty mirror.
  assert.equal(withDocker((args) => { if (args[3] === '-e') throw dockerStatus1(); throw new Error('unexpected') })().runs, 0)
  assert.deepEqual(readdirSync(empty.target), [PACK_MIRROR_STAMP_FILE])
  // A "no such file or directory" in ANY other error is a refusal now, not an empty mirror: it must not replace a good mirror.
  assert.throws(withDocker(() => { throw new Error('Error: No such container: ims-blue') }), /checking the pack source directory failed/)
  assert.throws(withDocker((args) => { if (args[0] === 'exec') return execAnswer(args); throw new Error('Error: no such file or directory') }), /docker cp of the pack chain failed/)
  // exit status 1 WITH stderr is docker complaining (a stopped container), not the command's answer
  assert.throws(withDocker(() => { throw Object.assign(new Error('Error response from daemon: container is not running'), { status: 1, stderr: 'Error response from daemon: container is not running' }) }), /checking the pack source directory failed/)
  assert.throws(withDocker(() => { throw new Error('Cannot connect to the Docker daemon') }), /checking the pack source directory failed/)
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
  agedOver(stale)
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
  for (const run of runs) chmodSync(path.join(m.target, run), 0o700)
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
  mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: stale.target, imsGid: IMS_GID }, { docker: (args: string[]) => (args[0] === 'exec' ? execAnswer(args) : ''), chown: () => undefined, rootUid: ME + 1, ancestorUids: [ME, 0], lstat: testLstat }, NOW)
  assert.ok(lstatSync(leftover).isDirectory(), 'a stale entry not owned by root is not removed')
})

test('the source probe: a symlinked source, a source behind a symlink, a non-directory and an oversized source are refused before any copy', () => {
  const cases: Array<[string, SourceFacts, RegExp]> = [
    ['resolves elsewhere', { resolved: '/' }, /symlink/],
    ['not a directory', { isDir: false }, /not a directory/],
    ['too big by du', { kib: PACK_MIRROR_MAX_BYTES / 1024 + 1 }, /more than .* bytes/],
  ]
  for (const [name, facts, expected] of cases) {
    const m = setup(makeSource(1), undefined, facts)
    assert.throws(() => m.run(), expected, name)
    assert.ok(!m.calls.some((c) => c[0] === 'cp'), `${name}: nothing copied`)
    assert.deepEqual(stagingLeft(m.base), [], name)
  }
})

test('the copy caps: more bytes or more entries than the cap are refused (a container that lies to du cannot fill the host)', () => {
  const dir = path.join(scratch(), 'tree')
  mkdirSync(dir)
  writeFileSync(path.join(dir, 'a'), 'x'.repeat(100))
  mkdirSync(path.join(dir, 'sub'))
  writeFileSync(path.join(dir, 'sub', 'b'), 'x'.repeat(100))
  assertCopyWithinCaps(dir, 1000, 10)
  assert.throws(() => assertCopyWithinCaps(dir, 150, 10), /more than 150 bytes/)
  assert.throws(() => assertCopyWithinCaps(dir, 1000, 2), /more than 2 entries/)
  // inside the real flow: a copy that is bigger than the cap is refused whole, staging removed, no mirror
  const big = path.join(scratch(), 'src')
  mkdirSync(big)
  const m = setup(big, (copy) => writeFileSync(path.join(copy, 'filler'), Buffer.alloc(2048)))
  assert.throws(() => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: m.target, imsGid: IMS_GID }, { ...m.deps, docker: (args: string[], o?: { timeoutMs?: number }) => { const r = m.deps.docker(args, o); if (args[0] === 'cp') writeFileSync(path.join(args[2]!, 'filler'), Buffer.alloc(PACK_MIRROR_MAX_BYTES + 1)); return r } }, NOW), /more than .* bytes/)
  assert.deepEqual(stagingLeft(m.base), [])
})

test('a copy that holds the pack\'s run lock (the pack holds it for its whole run) is refused at once, with no retry and nothing published', () => {
  const m = setup(makeSource(1), (copy) => writeFileSync(path.join(copy, PACK_LOCK_FILE), '{}'))
  assert.throws(() => m.run(), /run lock was present.*re-run this helper after the pack finishes/)
  assert.equal(m.calls.filter((c) => c[0] === 'cp').length, 1)
  assert.throws(() => lstatSync(m.target), /ENOENT/)
  assert.deepEqual(stagingLeft(m.base), [])
})

test('leftover staging directories are removed only when older than the limit: a concurrent run\'s live one survives', () => {
  const m = setup(makeSource(1))
  const live = path.join(m.base, '.pack-mirror-aaaaaaaaaaaaaaaa')
  const liveOld = path.join(m.base, '.pack-mirror-old-bbbbbbbbbbbbbbbb')
  const stale = path.join(m.base, '.pack-mirror-cccccccccccccccc')
  for (const dir of [live, liveOld, stale]) mkdirSync(dir)
  const recent = new Date(NOW.getTime() - 5 * 60_000)
  utimesSync(live, recent, recent)
  utimesSync(liveOld, recent, recent)
  agedOver(stale)
  m.run()
  assert.deepEqual(stagingLeft(m.base).sort(), [path.basename(liveOld), path.basename(live)].sort())
})

test('a cleanup failure AFTER the swap is a warning with the new mirror in place; a failed swap restores the previous mirror', () => {
  const m = setup(makeSource(1))
  m.run({}, new Date(NOW.getTime() - 60_000))
  // 1. the removal of the previous mirror fails after the swap: success, with a warning for each cleanup that failed
  const warned = setup(makeSource(1))
  mkdirSync(warned.target)
  writeFileSync(path.join(warned.target, PACK_MIRROR_STAMP_FILE), 'previous')
  chmodSync(path.join(warned.target, PACK_MIRROR_STAMP_FILE), 0o640)
  const result = mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: warned.target, imsGid: IMS_GID }, { ...warned.deps, remove: () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }) } }, NOW)
  assert.equal(result.runs, 1)
  assert.equal(result.warnings.length, 2)
  assert.match(result.warnings[0]!, /previous mirror could not be removed/)
  assert.match(result.warnings[1]!, /staging directory .* could not be removed/)
  for (const left of stagingLeft(warned.base)) rmSync(path.join(warned.base, left), { recursive: true, force: true })
  assert.ok(readdirSync(warned.target).includes(PACK_MIRROR_STAMP_FILE))
  // 2. the second rename fails: the previous mirror is put back and the error is raised
  const failing = setup(makeSource(1))
  failing.run({}, new Date(NOW.getTime() - 60_000))
  const before = readFileSync(path.join(failing.target, PACK_MIRROR_STAMP_FILE), 'utf8')
  let renames = 0
  assert.throws(() => mirrorPackChain({ name: 'ims-blue', slot: 'blue', release: SHA, envJson: ENV, target: failing.target, imsGid: IMS_GID }, { ...failing.deps, rename: (from: string, to: string) => { renames += 1; if (renames === 2) throw new Error('simulated rename failure'); renameSync(from, to) } }, NOW), /simulated rename failure/)
  assert.equal(readFileSync(path.join(failing.target, PACK_MIRROR_STAMP_FILE), 'utf8'), before, 'the previous mirror is back, unchanged')
  assert.deepEqual(stagingLeft(failing.base), [])
})

test('a stamp or run directory that others can write makes the previous mirror a non-mirror (never replaced)', () => {
  const m = setup(makeSource(1))
  m.run()
  chmodSync(path.join(m.target, PACK_MIRROR_STAMP_FILE), 0o666)
  assert.throws(() => m.run(), /not a root-owned single-link regular file that only root can write/)
  chmodSync(path.join(m.target, PACK_MIRROR_STAMP_FILE), 0o640)
  const run = readdirSync(m.target).find((n) => RUN_ID_RE.test(n))!
  chmodSync(path.join(m.target, run), 0o777)
  assert.throws(() => m.run(), /not a root-owned run directory that only root can write/)
  chmodSync(path.join(m.target, run), 0o750)
  assert.equal(m.run().runs, 1)
})

test('invalidateMirror removes a previous stamped mirror, keeps anything else, and is quiet when there is none', () => {
  const m = setup(makeSource(1))
  assert.deepEqual(invalidateMirror(m.target, m.deps), { status: 'clear' }, 'nothing there')
  m.run()
  // The stamped target is renamed aside BEFORE any deletion starts, so a reader (or a kill mid-delete) never sees a stamp-less chain at the target.
  const seen: Array<{ targetGone: boolean; aside: boolean }> = []
  assert.deepEqual(invalidateMirror(m.target, { ...m.deps, remove: (dir: string) => { seen.push({ targetGone: !existsSync(m.target), aside: path.basename(dir).startsWith('.pack-mirror-old-') }); rmSync(dir, { recursive: true, force: true }) } }), { status: 'clear' })
  assert.deepEqual(seen, [{ targetGone: true, aside: true }])
  assert.throws(() => lstatSync(m.target), /ENOENT/)
  assert.deepEqual(stagingLeft(m.base), [])
  m.run()
  // LOW-A: only the aside copy could not be deleted. The target is already gone (the gate fails closed), so the result is its own status and the sentence must NOT say a mirror may still be believed.
  const asideOnly = invalidateMirror(m.target, { ...m.deps, remove: () => { throw new Error('EBUSY') } })
  assert.equal(asideOnly.status, 'aside-remains')
  assert.match(asideOnly.detail, /remains in .*\.pack-mirror-old-.*could not be deleted/)
  assert.throws(() => lstatSync(m.target), /ENOENT/)
  const said = describeInvalidation(asideOnly)
  assert.doesNotMatch(said, /may still be believed/)
  assert.match(said, /no longer at the mirror path.*fails closed.*leftover copy/)
  assert.match(describeInvalidation({ status: 'kept', detail: 'because' }), /may still be believed until it ages out \(10 minutes\): because\./)
  assert.match(describeInvalidation({ status: 'clear' }), /previous pack mirror was removed/)
  const foreign = setup(makeSource(1))
  mkdirSync(foreign.target)
  writeFileSync(path.join(foreign.target, 'deployment.json'), 'precious')
  assert.deepEqual(invalidateMirror(foreign.target, foreign.deps), { status: 'clear' }, 'no stamp: not a mirror, left alone')
  assert.equal(readFileSync(path.join(foreign.target, 'deployment.json'), 'utf8'), 'precious')
  writeFileSync(path.join(foreign.target, PACK_MIRROR_STAMP_FILE), 'x')
  assert.match(String(invalidateMirror(foreign.target, foreign.deps).detail), /left alone/, 'a stamped directory holding other files is not a mirror')
  assert.ok(readdirSync(foreign.target).includes('deployment.json'))
  assert.equal(invalidateMirror(foreign.target, { ...foreign.deps, ancestorUids: [] }).status, 'kept')
  assert.match(String(invalidateMirror(foreign.target, { ...foreign.deps, ancestorUids: [] }).detail), /not root-controlled/)
})

/** main() with every host fact injected. */
function mainRig(over: { docker?: (args: string[], o?: { timeoutMs?: number }) => string; mirror?: boolean; getuid?: () => number; interpreter?: string | null; served?: () => { slot: 'blue'; release: string; buildId: string; env: Record<string, string> }; source?: string } = {}) {
  const base = scratch()
  const out = path.join(base, 'deployment.json')
  const mirror = path.join(base, 'mirror')
  const logs: string[] = []
  const rig = setup(over.source ?? makeSource(1))
  const docker = over.docker ?? ((args: string[], o?: { timeoutMs?: number }) => (args[0] === 'inspect' ? `${ENV}\n` : rig.deps.docker(args, o)))
  const argv = ['--out', out, ...(over.mirror === false ? [] : ['--pack-mirror', mirror])]
  const code = () => main(argv, {
    getuid: over.getuid ?? (() => 0),
    interpreterProblem: () => over.interpreter ?? null,
    readServed: over.served ?? (() => ({ slot: 'blue', release: SHA, buildId: 'build1234', env: {} })),
    deps: { ...rig.deps, docker },
    readPasswd: () => 'ims:x:1001:1234::/home/ims:/bin/bash\n',
    log: (line) => logs.push(line),
  })
  return { base, out, mirror, logs, code }
}

test('main(): exit codes and wiring (usage 2, not root 2, foreign node 2, unreadable deployment 1, success 0 with the mirror made)', () => {
  assert.equal(main(['--bogus'], { log: () => undefined }), 2)
  assert.equal(mainRig({ getuid: () => 1001 }).code(), 2)
  assert.equal(mainRig({ interpreter: 'x is not owned by root' }).code(), 2)
  const unreadable = mainRig({ served: () => { throw new Error('nginx does not report a serving slot') } })
  assert.equal(unreadable.code(), 1)
  assert.throws(() => lstatSync(unreadable.out), /ENOENT/, 'nothing written')
  const ok = mainRig()
  assert.equal(ok.code(), 0, ok.logs.join('\n'))
  assert.equal(JSON.parse(readFileSync(ok.out, 'utf8')).release, SHA)
  const stamp = JSON.parse(readFileSync(path.join(ok.mirror, PACK_MIRROR_STAMP_FILE), 'utf8'))
  assert.equal(stamp.slot, 'blue')
  assert.equal(stamp.release, SHA)
  assert.ok(ok.logs.some((l) => /Mirrored 1 reconciliation pack run/.test(l)))
  const snapshotOnly = mainRig({ mirror: false })
  assert.equal(snapshotOnly.code(), 0)
  assert.throws(() => lstatSync(snapshotOnly.mirror), /ENOENT/)
})

test('main(): a refused mirror refresh exits 1 and REMOVES the previous mirror (an older green must not outlive a newer red)', () => {
  const rig = mainRig()
  assert.equal(rig.code(), 0)
  assert.ok(lstatSync(rig.mirror).isDirectory())
  // the same locations, now with a source that is refused (extra file name in a run)
  const bad = makeSource(1)
  const run = readdirSync(bad).find((n) => RUN_ID_RE.test(n))!
  writeFileSync(path.join(bad, run, 'extra.txt'), 'x')
  const second = (() => {
    const logs: string[] = []
    const rig2 = setup(bad)
    const code = main(['--out', rig.out, '--pack-mirror', rig.mirror], {
      getuid: () => 0, interpreterProblem: () => null, readServed: () => ({ slot: 'blue', release: SHA, buildId: 'build1234', env: {} }),
      deps: { ...rig2.deps, docker: (args: string[], o?: { timeoutMs?: number }) => (args[0] === 'inspect' ? ENV : rig2.deps.docker(args, o)) },
      readPasswd: () => 'ims:x:1001:1234::/::\n', log: (l) => logs.push(l),
    })
    return { code, logs }
  })()
  assert.equal(second.code, 1, second.logs.join('\n'))
  assert.throws(() => lstatSync(rig.mirror), /ENOENT/, 'the previous mirror is gone')
  assert.ok(second.logs.some((l) => /previous pack mirror was removed/.test(l)))
  // an account that is not in passwd is also a refusal that invalidates
  const noAccount = mainRig()
  assert.equal(noAccount.code(), 0)
  const rigNo = main(['--out', noAccount.out, '--pack-mirror', noAccount.mirror, '--pack-mirror-account', 'nobodyhere'], { getuid: () => 0, interpreterProblem: () => null, readServed: () => ({ slot: 'blue', release: SHA, buildId: 'build1234', env: {} }), deps: { ...setup(makeSource(1)).deps, docker: (args: string[]) => (args[0] === 'inspect' ? ENV : '') , ancestorUids: [ME, 0], lstat: testLstat, rootUid: ME }, readPasswd: () => 'ims:x:1001:1234::/::\n', log: () => undefined })
  assert.equal(rigNo, 1)
  assert.throws(() => lstatSync(noAccount.mirror), /ENOENT/)
})

// The one thing a normal account cannot stand in for: root 0750/0640 files read by ANOTHER account through the group bit only, under the stamp's root-only policy.
test('end to end as root: a real root:group mirror is read by an unprivileged account that only has the group bit; a stamp it owns, or a writable one, is refused', { skip: ME !== 0 ? 'needs root (real chown and a child process under another uid)' : false }, () => {
  const GID = 65534
  const m = setup(makeSource(2), undefined, {}, { chown: (file: string, uid: number, gid: number) => lchownSync(file, uid, gid) })
  chmodSync(m.base, 0o755)
  m.run({ imsGid: GID })
  const code = "const mod = await import('./lib/ops/readiness-gate-pack.ts'); const readNewestPackReport = mod.readNewestPackReport ?? mod.default.readNewestPackReport; const r = readNewestPackReport(process.argv[1], new Date(process.argv[2])); console.log(JSON.stringify({ record: 'record' in r, runs: 'record' in r ? r.record.sequence : null, mirror: 'record' in r ? r.mirror : null, untrusted: 'untrusted' in r ? r.untrusted : null }))"
  const readAs = () => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, m.target, NOW.toISOString()], { uid: GID, gid: GID, cwd: process.cwd(), env: { ...process.env, HOME: '/tmp', TMPDIR: '/tmp' }, encoding: 'utf8' }).trim().split('\n').pop()!)
  const good = readAs()
  assert.deepEqual({ record: good.record, runs: good.runs, mirror: good.mirror }, { record: true, runs: 2, mirror: { slot: 'blue', release: SHA } })
  const stampFile = path.join(m.target, PACK_MIRROR_STAMP_FILE)
  lchownSync(stampFile, GID, GID)
  assert.match(readAs().untrusted, /not written by root/, 'a stamp the reader itself owns is not root-written')
  lchownSync(stampFile, 0, GID)
  chmodSync(stampFile, 0o664)
  assert.match(readAs().untrusted, /not written by root/, 'a group-writable stamp')
  chmodSync(stampFile, 0o640)
  const run = readdirSync(m.target).find((n) => RUN_ID_RE.test(n))!
  lchownSync(path.join(m.target, run), GID, GID)
  chmodSync(path.join(m.target, run), 0o700) // private and reader-owned: nothing but the root-only owner rules can refuse it (runDirProblem's allowedUids and the file-ancestor check both do; runDirProblem alone is proven in tests/reconciliation-pack/hardening.test.ts)
  assert.equal(readAs().record, false, 'a run directory owned by the reading account is not accepted under the root-only policy')
})

test('main(): a refusal before the mirror step (deployment unreadable, snapshot not writable) also removes the previous mirror', () => {
  const rig = mainRig()
  assert.equal(rig.code(), 0)
  const unreadable = main(['--out', rig.out, '--pack-mirror', rig.mirror], { getuid: () => 0, interpreterProblem: () => null, readServed: () => { throw new Error('nginx names green') }, deps: setup(makeSource(1)).deps, log: () => undefined })
  assert.equal(unreadable, 1)
  assert.throws(() => lstatSync(rig.mirror), /ENOENT/)
  const again = mainRig()
  assert.equal(again.code(), 0)
  const logs: string[] = []
  const notWritable = main(['--out', path.join(again.base, 'no-such-dir', 'deployment.json'), '--pack-mirror', again.mirror], { getuid: () => 0, interpreterProblem: () => null, readServed: () => ({ slot: 'blue', release: SHA, buildId: 'build1234', env: {} }), deps: setup(makeSource(1)).deps, log: (l) => logs.push(l) })
  assert.equal(notWritable, 1)
  assert.throws(() => lstatSync(again.mirror), /ENOENT/)
  assert.ok(logs.some((l) => /previous pack mirror was removed/.test(l)))
})

test('main(): when only the aside copy cannot be deleted after a refusal, the log says the mirror is gone and does not claim it may still be believed (LOW-A)', () => {
  const rig = mainRig()
  assert.equal(rig.code(), 0)
  const logs: string[] = []
  const rig2 = setup(makeSource(1))
  const code = main(['--out', rig.out, '--pack-mirror', rig.mirror], {
    getuid: () => 0, interpreterProblem: () => null, readServed: () => { throw new Error('nginx names green') },
    deps: { ...rig2.deps, remove: () => { throw new Error('EBUSY') } }, log: (l) => logs.push(l),
  })
  assert.equal(code, 1)
  assert.throws(() => lstatSync(rig.mirror), /ENOENT/, 'the target is gone')
  const text = logs.join('\n')
  assert.match(text, /no longer at the mirror path/)
  assert.doesNotMatch(text, /may still be believed/)
})

test('the lock: a second run that cannot get it stops WITHOUT touching the mirror or the leftovers, and says so (LOW-4)', () => {
  const rig = mainRig()
  assert.equal(rig.code(), 0)
  const before = readFileSync(path.join(rig.mirror, PACK_MIRROR_STAMP_FILE), 'utf8')
  // An old leftover that a second run would delete if it got as far as the cleanup, and a live run's lock.
  const leftover = path.join(rig.base, '.pack-mirror-old-0123456789abcdef')
  mkdirSync(leftover)
  agedOver(leftover)
  writeFileSync(path.join(rig.base, PACK_MIRROR_LOCK_FILE), `${process.pid} 0\n`, { mode: 0o600 })
  rig.logs.length = 0
  writeFileSync(rig.out, 'stale snapshot')
  assert.equal(rig.code(), 3, 'busy has its own exit code')
  assert.match(rig.logs.join('\n'), /another readiness-snapshot run is working on the pack mirror.*The mirror was not touched/)
  assert.ok(rig.logs.some((l) => /^Busy:/.test(l)), 'the busy log line starts with Busy:')
  const written = JSON.parse(readFileSync(rig.out, 'utf8')) as { version: number; slot: string; release: string }
  assert.deepEqual([written.version, written.slot, written.release], [1, 'blue', SHA], 'the --out snapshot is written with the new content even when the mirror step is busy')
  assert.ok(rig.logs.some((l) => /Wrote the deployment snapshot/.test(l)), 'the snapshot (it does not touch the mirror) is written before the lock is needed')
  assert.equal(readFileSync(path.join(rig.mirror, PACK_MIRROR_STAMP_FILE), 'utf8'), before, 'the mirror is exactly as it was')
  assert.ok(existsSync(leftover), 'the leftover cleanup did not run')
  assert.ok(existsSync(path.join(rig.base, PACK_MIRROR_LOCK_FILE)), "the other run's lock is not removed by the loser")
  // The same refusal paths do not touch it either: an unreadable deployment would otherwise invalidate the mirror.
  const refused = main(['--out', rig.out, '--pack-mirror', rig.mirror], { getuid: () => 0, interpreterProblem: () => null, readServed: () => { throw new Error('nginx names green') }, deps: setup(makeSource(1)).deps, log: () => undefined })
  assert.equal(refused, 1)
  assert.ok(existsSync(rig.mirror), 'a busy run never invalidates')
  assert.equal(readFileSync(path.join(rig.mirror, PACK_MIRROR_STAMP_FILE), 'utf8'), before)
})

test('the lock: taken and released around a run (also after a refusal); a dead owner is taken over; a live one is not', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  assert.equal(rig.code(), 0)
  assert.ok(!existsSync(lockFile), 'released after a successful run')
  const bad = mainRig({ served: () => { throw new Error('nginx names green') } })
  assert.equal(bad.code(), 1)
  assert.ok(!existsSync(path.join(bad.base, PACK_MIRROR_LOCK_FILE)), 'released after a refusal')
  const deps = { rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }
  const target = path.join(rig.base, 'mirror')
  const first = acquireMirrorLock(target, deps)
  assert.equal(first.held, true)
  assert.match(readFileSync(lockFile, 'utf8'), new RegExp(`^${process.pid} [0-9]+\\n$`))
  assert.deepEqual(readdirSync(rig.base).filter((n) => n.includes('.tmp-')), [], 'the temporary file is gone')
  const second = acquireMirrorLock(target, { ...deps, isAlive: () => true })
  assert.equal(second.held, false)
  assert.match(String(second.busy), /another run holds/)
  first.release()
  first.release()
  assert.ok(!existsSync(lockFile))
  // a crashed run's lock (its pid is gone) is taken over
  writeFileSync(lockFile, '999999 0\n', { mode: 0o600 })
  const takeover = acquireMirrorLock(target, { ...deps, isAlive: () => false })
  assert.equal(takeover.held, true)
  assert.match(readFileSync(lockFile, 'utf8'), new RegExp(`^${process.pid} `))
  assert.deepEqual(readdirSync(rig.base).filter((n) => n.includes('.stale-')), [], 'no stale-lock debris')
  takeover.release()
  // an unreadable owner (not a pid) is never taken over
  writeFileSync(lockFile, 'junk', { mode: 0o600 })
  assert.equal(acquireMirrorLock(target, { ...deps, isAlive: () => false }).held, false)
  // the lock lives in a root-controlled parent only: a parent root does not control is left to the refusals downstream (no lock file made)
  rmSync(lockFile)
  assert.equal(acquireMirrorLock(target, { ancestorUids: [], lstat: testLstat }).held, true)
  assert.ok(!existsSync(lockFile))
})

test('the lock name is not a leftover staging name, so the cleanup (which only removes matching directories) never reaches it', () => {
  assert.ok(!STALE_STAGING_RE.test(PACK_MIRROR_LOCK_FILE))
  assert.ok(!STALE_STAGING_RE.test(`${PACK_MIRROR_LOCK_FILE}.tmp-0123456789ab`))
  // and as a directory of that name, aged: the cleanup leaves it alone
  const m = setup(makeSource(1))
  const dir = path.join(m.base, PACK_MIRROR_LOCK_FILE)
  mkdirSync(dir)
  agedOver(dir)
  m.run()
  assert.ok(existsSync(dir))
})

test('the lock: release only removes the file this run made (a lock another run now holds is left alone)', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  const deps = { rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }
  const mine = acquireMirrorLock(path.join(rig.base, 'mirror'), deps)
  assert.equal(mine.held, true)
  linkSync(lockFile, `${lockFile}.keep`) // keeps the old inode allocated, so the new file cannot reuse its number
  rmSync(lockFile) // taken away (say, by hand), then another run makes its own
  writeFileSync(lockFile, '4242 7\n', { mode: 0o600 })
  if (mine.held) mine.release()
  assert.equal(readFileSync(lockFile, 'utf8'), '4242 7\n', "another run's lock survives a late release")
})

test('the lock: a reused pid is not the owner (start time differs); the same start time is', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  const deps = { rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }
  const target = path.join(rig.base, 'mirror')
  writeFileSync(lockFile, `${process.pid} 1\n`, { mode: 0o600 })
  const real = acquireMirrorLock(target, deps) // default liveness: this pid exists, and its real start time is not "1" on Linux
  if (process.platform === 'linux') { assert.equal(real.held, true, 'a live pid with another start time is a different process'); if (real.held) real.release() } else assert.equal(real.held, false)
  const seen: Array<[number, string]> = []
  writeFileSync(lockFile, '777 55\n', { mode: 0o600 })
  const busy = acquireMirrorLock(target, { ...deps, isAlive: (pid: number, start: string) => { seen.push([pid, start]); return true } })
  assert.equal(busy.held, false)
  assert.deepEqual(seen, [[777, '55']], 'pid and start time are both passed to the liveness check')
})

test('the lock: a lock another run replaced while it was being judged stale is given back, not deleted', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  const deps = { rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }
  writeFileSync(lockFile, '999999 0\n', { mode: 0o600 })
  // The seam: between the judgement and the rename another run replaces the dead lock with its own live one.
  const lockRename = (from: string, to: string) => { rmSync(from); writeFileSync(from, '31337 9\n', { mode: 0o600 }); renameSync(from, to) }
  const result = acquireMirrorLock(path.join(rig.base, 'mirror'), { ...deps, isAlive: () => false, lockRename })
  assert.equal(result.held, false)
  assert.match(String((result as { busy: string }).busy), /took .* while it was being judged stale/)
  assert.equal(readFileSync(lockFile, 'utf8'), '31337 9\n', 'the live lock is back under its name')
  assert.deepEqual(readdirSync(rig.base).filter((n) => n.includes('.stale-')), [])
})

test('the lock: an empty or partial lock (a crash, or anyone else) blocks while young and is taken over once older than 30 minutes', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  const deps = { rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }
  const target = path.join(rig.base, 'mirror')
  for (const junk of ['', '123', '123 ', 'abc def\n']) {
    writeFileSync(lockFile, junk, { mode: 0o600 })
    const young = acquireMirrorLock(target, deps)
    assert.equal(young.held, false, JSON.stringify(junk))
    assert.match(String((young as { busy: string }).busy), /not a pid yet/)
    const old = acquireMirrorLock(target, { ...deps, nowMs: Date.now() + 31 * 60_000 })
    assert.equal(old.held, true, `${JSON.stringify(junk)} older than 30 minutes`)
    if (old.held) old.release()
    assert.ok(!existsSync(lockFile))
  }
  // a crash after the temporary file was made (simulated by leaving one) leaves no lock NAME behind: the next run is not blocked by it
  const crashedTmp = path.join(rig.base, `${PACK_MIRROR_LOCK_FILE}.tmp-0123456789ab`)
  writeFileSync(crashedTmp, '123 4\n', { mode: 0o600 })
  assert.ok(!existsSync(lockFile))
  const next = acquireMirrorLock(target, deps)
  assert.equal(next.held, true, 'a leftover temporary file does not block the lock')
  if (next.held) next.release()
  assert.ok(existsSync(crashedTmp), 'and it is not the lock: only the sweep removes it')
})

test('the lock: ENOENT from the link (our temporary file was swept while paused) is busy, never the no-op lock', () => {
  const rig = mainRig()
  let links = 0
  const result = acquireMirrorLock(path.join(rig.base, 'mirror'), { ...lockDeps, lockLink: () => { links += 1; throw Object.assign(new Error('gone'), { code: 'ENOENT' }) } })
  assert.equal(result.held, false)
  assert.equal(links, 2, 'retried once with a new temporary file')
  assert.match(String((result as { busy: string }).busy), /temporary file vanished.*\(ENOENT\)/)
  assert.doesNotMatch(String((result as { busy: string }).busy), /competing/, 'not another run: our own file was removed')
  assert.ok(!existsSync(path.join(rig.base, PACK_MIRROR_LOCK_FILE)))
  assert.deepEqual(readdirSync(rig.base).filter((n) => n.includes('.tmp-')), [], 'no temporary file is left')
})

test('the lock: a temporary file that is already gone after a successful link leaves the lock HELD (no retry), and it is our file', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  let links = 0
  const result = acquireMirrorLock(path.join(rig.base, 'mirror'), {
    ...lockDeps,
    lockLink: (from: string, to: string) => { links += 1; linkSync(from, to) },
    lockUnlinkTmp: (file: string) => { rmSync(file); throw Object.assign(new Error('gone'), { code: 'ENOENT' }) },
  })
  assert.equal(result.held, true, 'the link succeeded, so the lock is ours')
  assert.equal(links, 1, 'never retried after a successful link')
  assert.equal(readFileSync(lockFile, 'utf8').split(' ')[0], String(process.pid), 'the lock file is the one this run made')
  if (result.held) result.release()
  assert.ok(!existsSync(lockFile), 'and release removes it')
})

const lockDeps = { rootUid: ME, ancestorUids: [ME, 0], lstat: testLstat }

test('the lock: a give-back that fails (the name was taken again) leaves the moved file in place, says two runs may be active, and is busy', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  writeFileSync(lockFile, '999999 0\n', { mode: 0o600 })
  // Another run replaced the dead lock first (so the moved file differs) and a third run has already made a new lock when the give-back link is tried (EEXIST).
  const lockRename = (from: string, to: string) => {
    rmSync(from)
    writeFileSync(from, '31337 9\n', { mode: 0o600 })
    renameSync(from, to)
    writeFileSync(from, '4242 7\n', { mode: 0o600 })
  }
  const result = acquireMirrorLock(path.join(rig.base, 'mirror'), { ...lockDeps, isAlive: () => false, lockRename })
  assert.equal(result.held, false)
  assert.match(String((result as { busy: string }).busy), /could not be given back.*two runs may be active.*counted from when the lock was created/)
  assert.equal(readFileSync(lockFile, 'utf8'), '4242 7\n', 'the newest lock is untouched')
  const moved = readdirSync(rig.base).filter((n) => n.includes('.stale-'))
  assert.equal(moved.length, 1, 'the moved-away file is left, not deleted')
  assert.equal(readFileSync(path.join(rig.base, moved[0]!), 'utf8'), '31337 9\n')
})

test('the lock: the same inode with different content is not the lock that was judged: it is given back', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  writeFileSync(lockFile, '999999 0\n', { mode: 0o600 })
  // rewritten in place after the judgement (same device and inode, other content), then moved away
  const lockRename = (from: string, to: string) => { writeFileSync(from, '31337 9\n'); renameSync(from, to) }
  const result = acquireMirrorLock(path.join(rig.base, 'mirror'), { ...lockDeps, isAlive: () => false, lockRename })
  assert.equal(result.held, false)
  assert.match(String((result as { busy: string }).busy), /took .* while it was being judged stale/)
  assert.equal(readFileSync(lockFile, 'utf8'), '31337 9\n', 'given back under its name')
  assert.deepEqual(readdirSync(rig.base).filter((n) => n.includes('.stale-')), [])
})

test('the lock: a parent that does not exist is the no-op lock (the refresh and the removal refuse on their own); any other creation error is busy', () => {
  const rootDir = () => ({ uid: 0, mode: 0o040755, isDirectory: () => true, isSymbolicLink: () => false })
  const missing = acquireMirrorLock('/nonexistent-pack-mirror-parent/mirror', { ancestorUids: [0], lstat: rootDir })
  assert.equal(missing.held, true)
  if (missing.held) missing.release()
  // a parent that is a regular file: creating the temporary file inside it fails with ENOTDIR, which is not EEXIST and not ENOENT
  const base = scratch()
  const file = path.join(base, 'plain-file')
  writeFileSync(file, 'x')
  const broken = acquireMirrorLock(path.join(file, 'mirror'), { ancestorUids: [0], lstat: rootDir })
  assert.equal(broken.held, false)
  assert.match(String((broken as { busy: string }).busy), /could not be made \(ENOTDIR\)/)
})

test('the lock: an existing lock that cannot be read (EACCES) is busy, and one that vanished while it was judged is retried', () => {
  const rig = mainRig()
  const lockFile = path.join(rig.base, PACK_MIRROR_LOCK_FILE)
  writeFileSync(lockFile, `${process.pid} 0\n`, { mode: 0o600 })
  const denied = acquireMirrorLock(path.join(rig.base, 'mirror'), { ...lockDeps, readLockFile: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } })
  assert.equal(denied.held, false)
  assert.match(String((denied as { busy: string }).busy), /could not be read \(EACCES\)/)
  assert.ok(existsSync(lockFile), 'an unreadable lock is left alone')
  // gone between the judgement and the read: the next attempt takes the name
  let reads = 0
  const vanished = acquireMirrorLock(path.join(rig.base, 'mirror'), { ...lockDeps, readLockFile: () => { reads += 1; rmSync(lockFile); throw Object.assign(new Error('gone'), { code: 'ENOENT' }) } })
  assert.equal(reads, 1)
  assert.equal(vanished.held, true)
  if (vanished.held) vanished.release()
})

test('the leftover sweep also removes the lock\'s own debris (.tmp-/.stale- regular root-owned files older than six hours), never a symlink, a young file or another name', () => {
  assert.ok(LOCK_LEFTOVER_RE.test(`${PACK_MIRROR_LOCK_FILE}.tmp-0123456789ab`))
  assert.ok(LOCK_LEFTOVER_RE.test(`${PACK_MIRROR_LOCK_FILE}.stale-0123456789ab`))
  assert.ok(!LOCK_LEFTOVER_RE.test(PACK_MIRROR_LOCK_FILE))
  assert.ok(!LOCK_LEFTOVER_RE.test(`${PACK_MIRROR_LOCK_FILE}.tmp-0123456789a`))
  assert.ok(!LOCK_LEFTOVER_RE.test(`${PACK_MIRROR_LOCK_FILE}.other-0123456789ab`))
  const m = setup(makeSource(1))
  const oldTmp = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.tmp-0123456789ab`)
  const oldStale = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.stale-0123456789ab`)
  const young = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.tmp-aaaaaaaaaaaa`)
  const other = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.keep-0123456789ab`)
  const victim = path.join(m.base, 'victim')
  const link = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.stale-bbbbbbbbbbbb`)
  for (const file of [oldTmp, oldStale, young, other, victim]) writeFileSync(file, 'x')
  symlinkSync(victim, link)
  const halfDay = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.tmp-eeeeeeeeeeee`)
  const dirNamed = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.tmp-222222222222`)
  const hexLink = path.join(m.base, '.pack-mirror-1111111111111111')
  const hexFile = path.join(m.base, '.pack-mirror-2222222222222222')
  writeFileSync(halfDay, 'x')
  writeFileSync(hexFile, 'x')
  mkdirSync(dirNamed)
  symlinkSync(victim, hexLink)
  for (const file of [oldTmp, oldStale, other, victim, hexFile, dirNamed]) debrisAged(file)
  debrisAged(link, true)
  debrisAged(hexLink, true)
  // a clock step must not expose a live run's file: 1 hour old is still inside the debris window (it is outside the staging directories' half hour)
  utimesSync(halfDay, new Date(NOW.getTime() - 3600_000), new Date(NOW.getTime() - 3600_000))
  m.run()
  assert.ok(!existsSync(oldTmp) && !existsSync(oldStale), 'old debris is removed')
  assert.ok(existsSync(halfDay), 'an hour-old temporary file is inside the debris window')
  assert.ok(existsSync(dirNamed) && lstatSync(dirNamed).isDirectory(), 'a directory under a debris name is not removed (regular files only)')
  assert.ok(existsSync(hexFile) && lstatSync(hexFile).isFile(), 'an old regular file named like a staging directory survives (directories only)')
  assert.ok(lstatSync(hexLink).isSymbolicLink() && existsSync(victim), 'an old symlink named like a staging directory survives and is not followed')
  assert.ok(existsSync(young), 'a young temporary file may belong to a live run')
  assert.ok(existsSync(other), 'only the two debris names')
  assert.ok(lstatSync(link).isSymbolicLink() && existsSync(victim), 'a symlink is never followed or removed')
})


test('caps: the defaults hold, an environment override raises or lowers them, a bad value is a refusal, and both the probe and the copy honour them (LOW-5)', () => {
  assert.deepEqual(packMirrorCaps({}), { maxBytes: PACK_MIRROR_MAX_BYTES, maxEntries: PACK_MIRROR_MAX_ENTRIES })
  assert.deepEqual(packMirrorCaps({ IMS_PACK_MIRROR_MAX_BYTES: '2147483648', IMS_PACK_MIRROR_MAX_ENTRIES: '40000' }), { maxBytes: 2147483648, maxEntries: 40000 })
  for (const bad of ['0', '-1', '1.5', 'abc', '1e9', '0x10', ' 5', '99999999999999999999']) assert.throws(() => packMirrorCaps({ IMS_PACK_MIRROR_MAX_BYTES: bad }), /IMS_PACK_MIRROR_MAX_BYTES must be a positive whole number/, bad)
  assert.throws(() => packMirrorCaps({ IMS_PACK_MIRROR_MAX_ENTRIES: 'many' }), /IMS_PACK_MIRROR_MAX_ENTRIES must be/)
  // the source probe: 600 MiB by du is refused by default, accepted with a raised byte cap
  const big = { kib: 600 * 1024 }
  const refused = setup(makeSource(1), undefined, big)
  assert.throws(() => refused.run(), /more than 536870912 bytes.*IMS_PACK_MIRROR_MAX_BYTES/)
  const raised = setup(makeSource(1), undefined, big, { env: { IMS_PACK_MIRROR_MAX_BYTES: String(1024 * 1024 * 1024) } })
  assert.equal(raised.run().runs, 1)
  // the copy measured on the host: a lowered entry cap refuses a normal copy and removes the staging copy; an invalid environment is a refusal before anything is copied
  const lowered = setup(makeSource(2), undefined, {}, { env: { IMS_PACK_MIRROR_MAX_ENTRIES: '3' } })
  assert.throws(() => lowered.run(), /more than 3 entries.*IMS_PACK_MIRROR_MAX_ENTRIES/)
  assert.deepEqual(stagingLeft(lowered.base), [])
  const invalid = setup(makeSource(1), undefined, {}, { env: { IMS_PACK_MIRROR_MAX_BYTES: 'lots' } })
  assert.throws(() => invalid.run(), /must be a positive whole number/)
  assert.ok(!invalid.calls.some((c) => c[0] === 'cp'), 'nothing was copied')
  assert.deepEqual(stagingLeft(invalid.base), [])
  assert.throws(() => assertCopyWithinCaps(makeSource(1), 10, 1000), /more than 10 bytes.*IMS_PACK_MIRROR_MAX_BYTES/)
})

test('the sweep window for the lock\'s debris is six hours (named constant), wider than the staging directories\' half hour', () => {
  assert.equal(LOCK_LEFTOVER_MIN_AGE_MS, 6 * 3_600_000)
  assert.ok(LOCK_LEFTOVER_MIN_AGE_MS > STALE_STAGING_MIN_AGE_MS)
})

test('the sweep: a parent that cannot be listed is a warning, never a failed refresh', { skip: ME === 0 && 'root can list any directory' }, () => {
  const m = setup(makeSource(1))
  // the listing is the helper's own readdirSync, so the parent is made write-and-search only (no read bit) for the run
  const result = (() => { chmodSync(m.base, 0o300); try { return m.run() } finally { chmodSync(m.base, 0o700) } })()
  assert.equal(result.runs, 1, 'the refresh succeeded')
  assert.ok(result.warnings.some((w) => /could not be listed for leftovers \(EACCES\)/.test(w)), result.warnings.join(' | '))
})

test('the sweep is best effort: a matching entry that vanishes (lstat ENOENT) or cannot be looked at never fails the refresh, and a non-root owner is left alone', () => {
  const m = setup(makeSource(1), undefined, {}, { sweepLstat: (file: string) => { if (file.endsWith('.tmp-0123456789ab')) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); if (file.endsWith('.tmp-cccccccccccc')) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return lstatSync(file) } })
  const vanished = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.tmp-0123456789ab`)
  const denied = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.tmp-cccccccccccc`)
  const swept = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.stale-dddddddddddd`)
  for (const file of [vanished, denied, swept]) { writeFileSync(file, 'x'); debrisAged(file) }
  const result = m.run()
  assert.equal(result.runs, 1, 'the refresh succeeded')
  assert.ok(!existsSync(swept), 'the other entries are still swept')
  assert.ok(existsSync(vanished) && existsSync(denied))
  assert.equal(result.warnings.length, 1, 'ENOENT is silent, any other error is a warning')
  assert.match(result.warnings[0]!, /could not be swept \(EACCES\)/)
})

test('the sweep removes only root-owned debris: with another uid as root, old matching files and directories survive', () => {
  const m = setup(makeSource(1), undefined, {}, { rootUid: ME + 1, ancestorUids: [ME, 0] })
  const file = path.join(m.base, `${PACK_MIRROR_LOCK_FILE}.stale-0123456789ab`)
  const dir = path.join(m.base, '.pack-mirror-eeeeeeeeeeeeeeee')
  writeFileSync(file, 'x')
  mkdirSync(dir)
  agedOver(dir)
  debrisAged(file)
  m.run()
  assert.ok(existsSync(file) && existsSync(dir), 'not root-owned: left alone')
})
