import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { CONFIG_IDENTITY_KEYS, compareConfigIdentity, isConfigIdentity, readConfigIdentity } from '../../lib/ops/config-identity.ts'
import { ARTEFACT_IDENTITY_TEXT, compareArtefactIdentity, readArtefactIdentity, type ArtefactDeps } from '../../lib/ops/artefact-identity.ts'
import { rehearsalWriterUids, verifyPublishedReport } from '../../lib/ops/published-report.ts'
import { readNewestRehearsal } from '../../lib/ops/readiness-gate-collect.ts'
import { assessRehearsalReport } from '../../lib/ops/readiness-gate.ts'
import { scratchRoot } from '../helpers/scratch-root'
import { GATE_ARTEFACT, GATE_BINDING, GATE_BUILD, GATE_CONFIG, NOW, greenRehearsal } from '../helpers/readiness-gate-fixtures.ts'

const SECRET_NAME = /SECRET|PASSWORD|TOKEN|DATABASE_URL|_KEY|CREDENTIAL|PRIVATE/i

test('config identity: the keys are non-secret by name, unique and documented', () => {
  assert.equal(new Set(CONFIG_IDENTITY_KEYS).size, CONFIG_IDENTITY_KEYS.length)
  for (const key of CONFIG_IDENTITY_KEYS) assert.doesNotMatch(key, SECRET_NAME, key)
  const doc = readFileSync(path.join(process.cwd(), 'docs/installation.md'), 'utf8')
  for (const key of CONFIG_IDENTITY_KEYS) assert.ok(doc.includes(`\`${key}\``), `docs/installation.md must list ${key}`)
})

test('config identity: digest is stable, ignores key order and everything not on the list, and never holds a value', () => {
  const env = { IMS_INSTANCE_ROLE: 'production', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'all', FILE_SCAN_MODE: 'disabled' }
  const a = readConfigIdentity(env)
  assert.equal(readConfigIdentity({ FILE_SCAN_MODE: 'disabled', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'all', IMS_INSTANCE_ROLE: 'production' }).digest, a.digest)
  assert.equal(readConfigIdentity({ ...env, DATABASE_URL: 'postgres://u:pw@h/db', AUTH_SECRET: 'zzz', UNRELATED: '1' }).digest, a.digest, 'secrets and unlisted keys do not enter the digest')
  const serialised = JSON.stringify(readConfigIdentity({ ...env, DATABASE_URL: 'postgres://u:sekrit@h/db' }))
  assert.ok(!serialised.includes('sekrit') && !serialised.includes('production'), 'no value appears in the record')
  assert.equal(isConfigIdentity(a), true)
  assert.notEqual(readConfigIdentity({ ...env, IMS_INSTANCE_ROLE: 'stage' }).digest, a.digest)
  assert.notEqual(readConfigIdentity({ ...env, FILE_SCAN_MODE: '' }).digest, readConfigIdentity({ IMS_INSTANCE_ROLE: 'production', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'all' }).digest, 'empty and unset differ')
})

test('config identity: comparison names the differing keys, not their values; absent and malformed are refused', () => {
  const report = readConfigIdentity({ IMS_INSTANCE_ROLE: 'production', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'all' })
  assert.deepEqual(compareConfigIdentity(report, report), { ok: true })
  const gate = readConfigIdentity({ IMS_INSTANCE_ROLE: 'production', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'none', XERO_ACCOUNTING_OUTBOX_ENABLED: 'true' })
  const result = compareConfigIdentity(report, gate)
  assert.equal(result.ok, false)
  assert.match(JSON.stringify(result), /PRODUCER_HOLD_ENFORCED_DESTINATIONS, XERO_ACCOUNTING_OUTBOX_ENABLED/)
  assert.doesNotMatch(JSON.stringify(result), /IMS_INSTANCE_ROLE|none|true/)
  const kindOf = (value: unknown) => { const r = compareConfigIdentity(value, gate); return r.ok ? 'ok' : r.kind }
  assert.equal(kindOf(undefined), 'absent')
  assert.equal(kindOf({ digest: 'x', keys: {} }), 'malformed')
})

function fakeDeps(files: Record<string, string>, containers: Record<string, string | Error>): ArtefactDeps & { dockerCalls: string[][] } {
  const dockerCalls: string[][] = []
  return {
    dockerCalls,
    exists: (file) => Object.keys(files).some((name) => name === file || name.startsWith(`${file}/`)),
    readFile: (file) => { if (!(file in files)) throw new Error(`ENOENT ${file}`); return files[file]! },
    docker: (args) => {
      dockerCalls.push(args)
      const answer = containers[args[1]!]
      if (answer === undefined) throw new Error(`No such container: ${args[1]}\nmore`)
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

test('artefact identity: reads the BUILD_ID of the slot deploy/current names, from inside the container', () => {
  const sha = 'c'.repeat(40)
  const deps = fakeDeps({ '/d/current': `${sha} green\n` }, { 'ims-green': 'GreenBuild42\n', 'ims-blue': 'OldBuild00\n' })
  assert.deepEqual(readArtefactIdentity({ repoRoot: '/r', deployDir: '/d' }, deps), { source: 'slot', slot: 'green', release: sha, buildId: 'GreenBuild42' })
  assert.deepEqual(deps.dockerCalls, [['exec', 'ims-green', 'cat', '/app/.next/BUILD_ID']])
})

test('artefact identity: a deploy host never falls back to the checkout or the other slot', () => {
  const sha = 'c'.repeat(40)
  const files = { '/d/current': `${sha} blue\n`, '/r/.next/BUILD_ID': 'CheckoutBuild1' }
  assert.throws(() => readArtefactIdentity({ repoRoot: '/r', deployDir: '/d' }, fakeDeps(files, { 'ims-green': 'Other123' })), /ims-blue/)
  assert.throws(() => readArtefactIdentity({ repoRoot: '/r', deployDir: '/d' }, fakeDeps(files, { 'ims-blue': '<html>not an id</html>' })), /does not hold a build id/)
  assert.throws(() => readArtefactIdentity({ repoRoot: '/r', deployDir: '/d' }, fakeDeps({ '/d/current': 'garbage' }, {})), /does not hold/)
  assert.throws(() => readArtefactIdentity({ repoRoot: '/r', deployDir: '/d' }, fakeDeps({ '/d/previous': 'x' }, {})), /cannot be read/)
})

test('artefact identity: without a deploy directory the checkout .next/BUILD_ID is read, and absence is an error', () => {
  const deps = fakeDeps({ '/r/.next/BUILD_ID': 'CheckoutBuild1\n' }, {})
  assert.deepEqual(readArtefactIdentity({ repoRoot: '/r', deployDir: '/nodeploy' }, deps), { source: 'checkout', slot: null, release: null, buildId: 'CheckoutBuild1' })
  assert.throws(() => readArtefactIdentity({ repoRoot: '/r2', deployDir: '/nodeploy' }, fakeDeps({}, {})), /no built artefact/)
})

test('artefact identity: comparison is on the build id; slot swap is the same artefact, another id is not', () => {
  assert.deepEqual(compareArtefactIdentity({ ...GATE_ARTEFACT }, GATE_ARTEFACT), { ok: true })
  assert.deepEqual(compareArtefactIdentity({ ...GATE_ARTEFACT, slot: 'green' }, GATE_ARTEFACT), { ok: true })
  const other = compareArtefactIdentity({ ...GATE_ARTEFACT, buildId: 'AnotherBuild9' }, GATE_ARTEFACT)
  assert.equal(other.ok, false)
  assert.match(JSON.stringify(other), /AnotherBuild9.*not the deployed Xk3pQ9aLmN2vB7/)
  assert.equal(compareArtefactIdentity(undefined, GATE_ARTEFACT).ok, false)
  assert.equal(compareArtefactIdentity({ buildId: 'x' }, GATE_ARTEFACT).ok, false)
  assert.match(JSON.stringify(compareArtefactIdentity(null, GATE_ARTEFACT)), new RegExp(ARTEFACT_IDENTITY_TEXT.absent.slice(0, 30)))
})

test('the gate refuses a report whose artefact or configuration differs from the deployment, naming what differs', () => {
  const run = (over: Parameters<typeof greenRehearsal>[0], binding = GATE_BINDING) => assessRehearsalReport({ digest: { ok: true }, parsed: greenRehearsal(over), location: '/x' }, NOW, GATE_BUILD, binding)
  assert.equal(run({}).kind, 'pass', 'control')
  const otherArtefact = run({ artefact: { ...GATE_ARTEFACT, buildId: 'RehearsedBuild7' } })
  assert.equal(otherArtefact.kind, 'fail')
  assert.match(JSON.stringify(otherArtefact), /RehearsedBuild7.*Xk3pQ9aLmN2vB7/)
  assert.equal(run({ artefact: null }).kind, 'fail')
  assert.match(JSON.stringify(run({ artefact: null })), /no build artefact identity/)
  const changedConfig = readConfigIdentity({ IMS_INSTANCE_ROLE: 'production', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero' })
  const cfg = run({}, { ...GATE_BINDING, config: changedConfig })
  assert.equal(cfg.kind, 'fail')
  assert.match(JSON.stringify(cfg), /PRODUCER_HOLD_ENFORCED_DESTINATIONS/)
  assert.equal(run({ config: undefined as never }).kind, 'fail')
  assert.equal(run({ schemaVersion: 2 as never }).kind, 'fail')
  assert.match(JSON.stringify(run({ schemaVersion: 2 as never })), /predates the build artefact and configuration binding/)
  const unreadable = run({}, { ...GATE_BINDING, artefact: { unreadable: 'container ims-blue is not running' } })
  assert.equal(unreadable.kind, 'unreadable')
  assert.match(JSON.stringify(unreadable), /container ims-blue is not running/)
  assert.equal(GATE_CONFIG.digest.length, 64)
})

// ---- report authenticity: who could have written it ----

function publish(root: string, name: string): string {
  const dir = path.join(root, name)
  mkdirSync(dir, { mode: 0o755 })
  const md = '# report\n'
  writeFileSync(path.join(dir, 'readiness-report.md'), md, { mode: 0o644 })
  const body = { ...greenRehearsal(), companionMarkdownSha256: createHash('sha256').update(md).digest('hex') }
  writeFileSync(path.join(dir, 'readiness-report.json'), JSON.stringify(body), { mode: 0o644 })
  return dir
}

test('rehearsal report trust: a writer outside root and the service account is refused; hard links are refused', () => {
  const root = mkdtempSync(path.join(scratchRoot(), 'rehearsal-trust-'))
  try {
    const dir = publish(root, 'run-1')
    const me = process.getuid!()
    assert.ok('digest' in readNewestRehearsal(root, verifyPublishedReport, { allowedUids: [0, me] }), 'control: the owner is allowed')
    const refused = readNewestRehearsal(root, verifyPublishedReport, { allowedUids: [0, me + 1000] })
    assert.ok('untrusted' in refused && /not one of the accounts allowed to write evidence/.test(refused.untrusted), JSON.stringify(refused))
    // The legacy default (root or the running account) still accepts it.
    assert.ok('digest' in readNewestRehearsal(root, verifyPublishedReport))
    linkSync(path.join(dir, 'readiness-report.json'), path.join(root, 'alias.json'))
    const linked = readNewestRehearsal(root, verifyPublishedReport, { allowedUids: [0, me], refuseHardlinks: true })
    assert.ok('untrusted' in linked && /hard links/.test(linked.untrusted), JSON.stringify(linked))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rehearsal writer uids: root plus the named accounts from passwd; unknown accounts ignored', () => {
  const passwd = 'root:x:0:0::/root:/bin/bash\nims:x:998:998::/home/ims:/bin/bash\nbob:x:1001:1001::/home/bob:/bin/bash\n'
  assert.deepEqual(rehearsalWriterUids({}, passwd), [0, 998])
  assert.deepEqual(rehearsalWriterUids({ IMS_REHEARSAL_TRUSTED_ACCOUNTS: 'ims, ghost' }, passwd), [0, 998])
  assert.deepEqual(rehearsalWriterUids({}, 'root:x:0:0::/root:/bin/bash\n'), [0])
})
