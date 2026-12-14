import assert from 'node:assert/strict'
import test from 'node:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { DEFAULT_SNAPSHOT_FILE, SNAPSHOT_MAX_AGE_MS, STILL_SERVING_TEXT, confirmStillServing, defaultLiveProbe, type LiveProbe, type ServedDeployment } from '../../lib/ops/artefact-identity.ts'
import { gitSpawnOptions } from '../../lib/ops/build-identity.ts'
import { CONFIG_IDENTITY_TEXT } from '../../lib/ops/config-identity.ts'
import { readDatabaseUrlFile } from '../../lib/ops/database-url-file.ts'
import { buildSnapshot, interpreterProblem, writeSnapshotFile } from '../../deploy/bin/readiness-snapshot.mjs'
import { parseGateArgs } from '../../scripts/readiness-gate.ts'
import { scratchRoot } from '../helpers/scratch-root'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SERVED: ServedDeployment = { artefact: { source: 'slot', slot: 'blue', release: SHA_A, buildId: 'Xk3pQ9aLmN2vB7' }, env: {} }
const probe = (current: string | Error, header: string | null): LiveProbe => ({
  readCurrent: () => { if (current instanceof Error) throw current; return current },
  readHeaderSlot: () => header,
})

test('live re-check: passes only while deploy/current AND nginx still name the snapshot slot and release', () => {
  assert.doesNotThrow(() => confirmStillServing(SERVED, probe(`${SHA_A} blue`, 'blue')), 'control')
  // A deploy after the snapshot: new release on the other slot.
  assert.throws(() => confirmStillServing(SERVED, probe(`${SHA_B} green`, 'green')), /deployment changed since the snapshot/)
  // Same slot, new release (a redeploy over the slot's name in current).
  assert.throws(() => confirmStillServing(SERVED, probe(`${SHA_B} blue`, 'blue')), /deployment changed since the snapshot.*release/)
  // current still names the snapshot, but nginx serves the other slot.
  assert.throws(() => confirmStillServing(SERVED, probe(`${SHA_A} blue`, 'green')), /deployment changed since the snapshot/)
  assert.match(STILL_SERVING_TEXT.changed('x'), /take a new snapshot as root/)
})

test('live re-check fails closed: an unreadable or malformed current, or no nginx header, is a refusal never a pass', () => {
  const enoent = Object.assign(new Error('no such file'), { code: 'ENOENT' })
  assert.throws(() => confirmStillServing(SERVED, probe(enoent, 'blue')), /cannot be confirmed.*ENOENT/)
  for (const bad of ['', 'garbage', `${SHA_A}`, `${SHA_A} red`, `${SHA_A} blue extra`, 'abc blue']) assert.throws(() => confirmStillServing(SERVED, probe(bad, 'blue')), /cannot be confirmed/, bad)
  for (const header of [null, '', 'red']) assert.throws(() => confirmStillServing(SERVED, probe(`${SHA_A} blue`, header)), /cannot be confirmed/, String(header))
})

test('live probe: a non-loopback IMS_FRONT_URL and a missing deploy directory are refused', () => {
  assert.throws(() => defaultLiveProbe({ IMS_FRONT_URL: 'https://ims.example.com' }).readCurrent(), /IMS_FRONT_URL must be/)
  assert.throws(() => defaultLiveProbe({ IMS_DEPLOY_DIR: '/nonexistent-ims-deploy-dir' }).readCurrent(), /ENOENT/)
})

test('the snapshot is believed for at most 10 minutes and lives in a root-owned non-sticky directory, not the shared temp directory', () => {
  assert.equal(SNAPSHOT_MAX_AGE_MS, 10 * 60 * 1000)
  assert.equal(DEFAULT_SNAPSHOT_FILE, '/var/lib/ims-readiness/deployment.json')
  const bootstrap = readFileSync(path.join(process.cwd(), 'deploy/bin/host-bootstrap.sh'), 'utf8')
  assert.match(bootstrap, /install -d -m 0755 "\$R\/var\/lib\/ims-readiness"/)
  assert.ok(!/ims-readiness-deployment\.json/.test(readFileSync(path.join(process.cwd(), 'docs/installation.md'), 'utf8')), 'no doc still names the old shared-temp snapshot path')
  assert.match(readFileSync(path.join(process.cwd(), 'docs/installation.md'), 'utf8'), /under 10 minutes old/)
})

test('snapshot writer: a pre-created predictable temporary name (by pid) cannot block it', () => {
  const root = mkdtempSync(path.join(scratchRoot(), 'snapshot-block-'))
  try {
    const target = path.join(root, 'deployment.json')
    mkdirSync(`${target}.tmp-${process.pid}`) // what an attacker would pre-create
    writeSnapshotFile(target, buildSnapshot({ slot: 'blue', release: SHA_A, buildId: 'Xk3pQ9aLmN2vB7', env: {} }, new Date()))
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).release, SHA_A)
    assert.deepEqual(readdirSync(root).filter((n) => n.includes('.tmp-') && n !== `deployment.json.tmp-${process.pid}`), [], 'no temporary file left behind')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the helper runs only under a root-owned node with root-only ancestors', () => {
  const real = (p: string) => p
  const tree = (map: Record<string, { uid: number; mode: number }>) => (p: string) => map[p] ?? { uid: 0, mode: 0o755 }
  assert.equal(interpreterProblem('/usr/bin/node', tree({}), real), null, 'control')
  assert.match(interpreterProblem('/home/ims/.nvm/bin/node', tree({ '/home/ims/.nvm/bin/node': { uid: 998, mode: 0o755 } }), real) ?? '', /not owned by root/)
  assert.match(interpreterProblem('/usr/bin/node', tree({ '/usr': { uid: 998, mode: 0o755 } }), real) ?? '', /\/usr is not owned by root/)
  assert.match(interpreterProblem('/usr/bin/node', tree({ '/usr/bin': { uid: 0, mode: 0o775 } }), real) ?? '', /writable by group or others/)
  assert.match(interpreterProblem('/usr/bin/node', () => { throw Object.assign(new Error('x'), { code: 'EACCES' }) }, real) ?? '', /cannot inspect/)
  assert.match(interpreterProblem('/usr/bin/node', tree({}), () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }) }) ?? '', /cannot resolve/)
  const bootstrap = readFileSync(path.join(process.cwd(), 'deploy/bin/host-bootstrap.sh'), 'utf8')
  assert.match(bootstrap, /node_bin="\$\{IMS_BOOTSTRAP_NODE:-\/usr\/bin\/node\}"/, 'the bootstrap checks /usr/bin/node, not whatever is first on PATH')
  assert.ok(!/command -v node/.test(bootstrap))
  assert.match(bootstrap, /apt-get install -y --no-install-recommends nodejs/, 'nodejs is installed by the bootstrap, best effort (root-owned /usr/bin/node)')
  assert.ok(!/want=\([^)]*nodejs/.test(bootstrap), 'nodejs is not among the required packages')
  assert.match(bootstrap, /log "WARNING: \$node_problem/, 'a node that is not root\'s is a warning')
  assert.ok(!/die "[^"]*node/.test(bootstrap), 'no node problem aborts the bootstrap before the deploy scripts are installed')
  const helper = readFileSync(path.join(process.cwd(), 'deploy/bin/readiness-snapshot.mjs'), 'utf8')
  assert.equal(helper.split('\n')[0], '#!/usr/bin/node', 'the shebang names the root-owned node, not PATH')
  assert.match(helper, /only catches an honest misconfiguration/)
})

test('git as root in a root-owned checkout also needs a root-owned, not group/other-writable .git/config', () => {
  const stat = (map: Record<string, { uid: number; gid: number; mode: number } | 'missing'>) => (p: string) => {
    const hit = map[p]
    if (hit === 'missing') throw Object.assign(new Error('nope'), { code: 'ENOENT' })
    return hit ?? { uid: 0, gid: 0, mode: 0o755 }
  }
  assert.doesNotThrow(() => gitSpawnOptions('/r', 0, '/nonexistent', stat({})), 'control')
  assert.throws(() => gitSpawnOptions('/r', 0, '/nonexistent', stat({ '/r/.git/config': { uid: 998, gid: 998, mode: 0o644 } })), /\.git\/config is not owned by root/)
  assert.throws(() => gitSpawnOptions('/r', 0, '/nonexistent', stat({ '/r/.git/config': { uid: 0, gid: 0, mode: 0o664 } })), /\.git\/config is not owned by root or is writable/)
  assert.throws(() => gitSpawnOptions('/r', 0, '/nonexistent', stat({ '/r/.git/config': 'missing' })), /cannot be inspected/)
  // A non-root account is unchanged, and a checkout owned by another account runs as that account (its own config is its own business).
  assert.doesNotThrow(() => gitSpawnOptions('/r', 1000, '/nonexistent', stat({ '/r/.git/config': { uid: 998, gid: 998, mode: 0o666 } })))
  assert.equal(gitSpawnOptions('/r', 0, '/nonexistent', stat({ '/r': { uid: 998, gid: 997, mode: 0o755 }, '/r/.git': { uid: 998, gid: 997, mode: 0o755 }, '/r/.git/config': { uid: 998, gid: 997, mode: 0o666 } })).uid, 998)
  const source = readFileSync(path.join(process.cwd(), 'lib/ops/build-identity.ts'), 'utf8')
  assert.match(source, /core\.fsmonitor=false/)
  assert.match(source, /core\.hooksPath=\/dev\/null/)
})

test('wording: the mismatch message says the configuration was RECORDED from the snapshot, not that the rehearsal ran with it; no doc says the gate runs as root', () => {
  assert.match(CONFIG_IDENTITY_TEXT.mismatch(['A']), /recorded from the snapshot at rehearsal time/)
  assert.doesNotMatch(CONFIG_IDENTITY_TEXT.mismatch(['A']), /ran with/)
  const docs = readFileSync(path.join(process.cwd(), 'docs/installation.md'), 'utf8')
  assert.doesNotMatch(docs, /the gate, run as root/)
  assert.doesNotMatch(readFileSync(path.join(process.cwd(), 'lib/ops/readiness-gate-collect.ts'), 'utf8'), /the gate runs as root/)
  assert.doesNotMatch(readFileSync(path.join(process.cwd(), 'docs/first-load-apply.md'), 'utf8'), /additionally bound to the deployed `\.next\/BUILD_ID`/)
})

// ---- --database-url-file ----

function urlFile(t: { after: (fn: () => void) => void }, content: string, mode = 0o600): string {
  const root = mkdtempSync(path.join(scratchRoot(), 'dburl-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'db.env')
  writeFileSync(file, content, { mode })
  chmodSync(file, mode)
  return file
}

test('database url file: one literal DATABASE_URL line in a 0600 file is read; every other shape is refused without echoing the value', (t) => {
  const url = 'postgresql://u:p$w"d@127.0.0.1:5432/db?sslmode=disable'
  assert.deepEqual(readDatabaseUrlFile(urlFile(t, `DATABASE_URL=${url}\n`)), { ok: true, url }, 'literal: no quote or $ handling')
  assert.deepEqual(readDatabaseUrlFile(urlFile(t, `# written by root\n\nDATABASE_URL=${url}\r\n`)), { ok: true, url })
  const refusals: Array<[string, string, number?]> = [
    ['two lines', `DATABASE_URL=${url}\nOTHER=1\n`],
    ['another key', 'FOO=postgresql://x@h/db\n'],
    ['empty', ''],
    ['not a postgres url', 'DATABASE_URL=mysql://u:p@h/db\n'],
    ['group readable', `DATABASE_URL=${url}\n`, 0o640],
    ['world readable', `DATABASE_URL=${url}\n`, 0o644],
    ['group writable', `DATABASE_URL=${url}\n`, 0o620],
  ]
  for (const [name, content, mode] of refusals) {
    const result = readDatabaseUrlFile(urlFile(t, content, mode))
    assert.equal(result.ok, false, name)
    assert.doesNotMatch(JSON.stringify(result), /u:p|p\$w/, `${name}: the value is never echoed`)
  }
  const dir = path.dirname(urlFile(t, `DATABASE_URL=${url}\n`))
  assert.equal(readDatabaseUrlFile(path.join(dir, 'absent')).ok, false)
  symlinkSync(path.join(dir, 'db.env'), path.join(dir, 'link'))
  assert.equal(readDatabaseUrlFile(path.join(dir, 'link')).ok, false, 'a symlink is never followed')
})

test('--database-url-file is parsed once and takes a value', () => {
  const ok = parseGateArgs(['--phase', 'P0', '--database-url-file', '/x/db.env'])
  assert.ok(!('error' in ok) && ok.databaseUrlFile === '/x/db.env')
  assert.ok('error' in parseGateArgs(['--phase', 'P0', '--database-url-file']))
  assert.ok('error' in parseGateArgs(['--phase', 'P0', '--database-url-file', '/a', '--database-url-file', '/b']))
  const none = parseGateArgs(['--phase', 'P0'])
  assert.ok(!('error' in none) && none.databaseUrlFile === null)
  assert.ok(existsSync(path.join(process.cwd(), 'lib/ops/database-url-file.ts')))
})
