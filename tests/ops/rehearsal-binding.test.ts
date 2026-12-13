import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { realpathSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { CONFIG_IDENTITY_KEYS, compareConfigIdentity, isConfigIdentity, parseConfigFile, readConfigIdentity, renderConfigFile } from '../../lib/ops/config-identity.ts'
import { gitArgv } from '../../lib/ops/build-identity.ts'
import { compareRelease, defaultDeploymentDeps, dockerChildEnv, parseContainerEnv, readServedDeployment, type DeploymentDeps } from '../../lib/ops/artefact-identity.ts'
import { rehearsalWriterUids, verifyPublishedReport } from '../../lib/ops/published-report.ts'
import { readNewestRehearsal } from '../../lib/ops/readiness-gate-collect.ts'
import { assessRehearsalReport } from '../../lib/ops/readiness-gate.ts'
import { scratchRoot } from '../helpers/scratch-root'
import { type GateBinding } from '../../lib/ops/readiness-gate.ts'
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
  assert.ok(!serialised.includes('sekrit') && !serialised.includes('postgres'), 'an unlisted (secret) key never reaches the record, not even hashed')
  assert.ok(!serialised.includes('production'), 'no value is stored in the clear (the per-key hashes of low-entropy values are NOT confidential: the keys must stay non-sensitive)')
  assert.equal(isConfigIdentity(a), true)
  assert.notEqual(readConfigIdentity({ ...env, IMS_INSTANCE_ROLE: 'stage' }).digest, a.digest)
  assert.notEqual(readConfigIdentity({ ...env, FILE_SCAN_MODE: '' }).digest, readConfigIdentity({ IMS_INSTANCE_ROLE: 'production', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'all' }).digest, 'empty and unset differ')
})

test('config identity: comparison names the differing keys, not their values; absent and malformed are refused', () => {
  const report = { ...readConfigIdentity({ IMS_INSTANCE_ROLE: 'production', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'all' }), source: 'export' as const }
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

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
type Container = { running?: boolean; image?: string; release?: string | Error; buildId?: string | Error; env?: string[] | Error }

function fakeDeps(files: Record<string, string>, containers: Record<string, Container>, header: string | null): DeploymentDeps & { dockerCalls: string[][] } {
  const dockerCalls: string[][] = []
  return {
    dockerCalls,
    exists: (file) => Object.keys(files).some((name) => name === file || name.startsWith(`${file}/`)),
    readFile: (file) => { if (!(file in files)) throw new Error(`ENOENT ${file}`); return files[file]! },
    headerSlot: () => header,
    docker: (args) => {
      dockerCalls.push(args)
      const name = args[args[0] === 'inspect' ? 3 : 1]!.replace(/^ims-/, '')
      const c = containers[name]
      if (!c) throw new Error(`No such container: ims-${name}\nmore`)
      const val = (v: string | Error | string[] | undefined, fallback: string): string => { if (v instanceof Error) throw v; return Array.isArray(v) ? JSON.stringify(v) : (v ?? fallback) }
      if (args[0] === 'inspect') {
        if (args[2] === '{{.State.Running}}') return `${c.running ?? true}\n`
        if (args[2] === '{{.Config.Image}}') return `ghcr.io/x/ims:${c.image ?? SHA_A}\n`
        return val(c.env, '[]')
      }
      return args[3] === '/app/RELEASE_SHA' ? val(c.release, SHA_A) : val(c.buildId, 'Xk3pQ9aLmN2vB7')
    },
  }
}
const CURRENT = { '/d/current': `${SHA_A} blue\n` }
const read = (deps: DeploymentDeps) => readServedDeployment({ deployDir: '/d' }, deps)

test('served deployment: reads release, BUILD_ID and ONLY the listed environment keys from the serving container', () => {
  const env = ['PATH=/usr/bin', 'DATABASE_URL=postgres://u:sekrit@h/db', 'AUTH_SECRET=zzz', 'IMS_INSTANCE_ROLE=production', 'XERO_ALLOWED_TENANT_NAMES=OneTwo3D Ltd', 'FILE_SCAN_MODE=a=b']
  const deps = fakeDeps(CURRENT, { blue: { env } }, 'blue')
  const served = read(deps)
  assert.deepEqual(served.artefact, { source: 'slot', slot: 'blue', release: SHA_A, buildId: 'Xk3pQ9aLmN2vB7' })
  assert.deepEqual(served.env, { IMS_INSTANCE_ROLE: 'production', XERO_ALLOWED_TENANT_NAMES: 'OneTwo3D Ltd', FILE_SCAN_MODE: 'a=b' }, 'literal values, split at the first =, secrets dropped')
  assert.ok(deps.dockerCalls.every((call) => call[0] === 'inspect' || (call[0] === 'exec' && call[2] === 'cat')))
})

test('served deployment: slot disagreement, stopped container, tag mismatch, missing or wrong release are all refused', () => {
  const ok = { blue: {} }
  assert.throws(() => read(fakeDeps({ '/d/current': `${SHA_A} green\n` }, { green: {}, blue: {} }, 'blue')), /nginx serves the blue slot but .* names green/)
  assert.throws(() => read(fakeDeps(CURRENT, ok, null)), /does not report a serving slot/)
  assert.throws(() => read(fakeDeps(CURRENT, ok, 'none')), /does not report a serving slot/)
  assert.throws(() => read(fakeDeps(CURRENT, { blue: { running: false } }, 'blue')), /not running/)
  assert.throws(() => read(fakeDeps(CURRENT, { blue: { image: SHA_B } }, 'blue')), /image tag b+, but .* records a+/)
  assert.throws(() => read(fakeDeps(CURRENT, { blue: { release: new Error('cat: No such file') } }, 'blue')), /built before the release sha was baked in/)
  assert.throws(() => read(fakeDeps(CURRENT, { blue: { release: '' } }, 'blue')), /does not hold a full commit sha/)
  assert.throws(() => read(fakeDeps(CURRENT, { blue: { release: SHA_B } }, 'blue')), /carries release b+ inside, but its image tag is a+/)
  assert.throws(() => read(fakeDeps(CURRENT, { blue: { buildId: '<html>' } }, 'blue')), /does not hold a build id/)
  assert.throws(() => read(fakeDeps(CURRENT, { blue: { env: new Error('boom') } }, 'blue')), /environment of ims-blue could not be read/)
  assert.throws(() => read(fakeDeps({ '/d/current': 'garbage' }, ok, 'blue')), /does not hold/)
  assert.throws(() => read(fakeDeps({ '/d/previous': 'x' }, ok, 'blue')), /cannot be read/)
  assert.doesNotThrow(() => read(fakeDeps(CURRENT, ok, 'blue')), 'control')
})

test('served deployment: NO checkout fallback; a missing deploy directory is an error, never a pass', () => {
  const files = { '/r/.next/BUILD_ID': 'CheckoutBuild1\n' }
  assert.throws(() => readServedDeployment({ deployDir: '/nodeploy' }, fakeDeps(files, {}, null)), /does not exist.*no checkout fallback/)
  assert.throws(() => readServedDeployment({ deployDir: '/nodeploy' }, fakeDeps(files, { blue: {} }, 'blue')), /not a blue\/green deployment/)
  const saved = process.env.IMS_DEPLOY_DIR
  process.env.IMS_DEPLOY_DIR = '/srv/ims/deploy-typo'
  try {
    assert.throws(() => readServedDeployment({}, fakeDeps(files, {}, null)), /\(IMS_DEPLOY_DIR\) does not exist/)
  } finally {
    if (saved === undefined) delete process.env.IMS_DEPLOY_DIR; else process.env.IMS_DEPLOY_DIR = saved
  }
})

test('front URL: only a loopback origin is accepted', () => {
  assert.doesNotThrow(() => defaultDeploymentDeps('http://127.0.0.1:3000'))
  assert.doesNotThrow(() => defaultDeploymentDeps('http://localhost:3000'))
  for (const bad of ['https://ims.example.com', 'http://example.com:3000', 'http://127.0.0.1.evil.com:3000', 'http://127.0.0.1', 'http://127.0.0.1:3000/x', 'http://user@127.0.0.1:3000']) assert.throws(() => defaultDeploymentDeps(bad), /IMS_FRONT_URL must be/, bad)
})

test('git is run with safe.directory for this checkout so a root gate can read an ims-owned repository', () => {
  const argv = gitArgv(process.cwd(), ['rev-parse', 'HEAD'])
  assert.deepEqual(argv, ['-c', `safe.directory=${realpathSync(process.cwd())}`, '-C', process.cwd(), 'rev-parse', 'HEAD'])
})

test('gate wiring: the CLI reads the serving container and applies the rehearsal trust policy', () => {
  const source = readFileSync(path.join(process.cwd(), 'scripts/readiness-gate.ts'), 'utf8')
  assert.match(source, /readServedDeployment: \(\) => readServedDeployment\(\)/)
  assert.match(source, /readNewestRehearsal\(dir, verifyPublishedReport, rehearsalTrustPolicy\(\)\)/)
})

test('--config-file: the rehearsal refuses a file that is not root-owned, and the digest source is recorded', async (t) => {
  if (process.getuid!() === 0) { t.skip('the rehearsal refuses root before it reads the file'); return }
  const { runRehearsal, parseArgs } = await import('../../scripts/rehearse-first-install.ts')
  assert.deepEqual(parseArgs(['--config-file', '/x']), { configFile: '/x', help: false })
  const root = mkdtempSync(path.join(scratchRoot(), 'config-file-'))
  try {
    const file = path.join(root, 'config.env')
    writeFileSync(file, 'IMS_INSTANCE_ROLE=production\n', { mode: 0o644 })
    const outcome = await runRehearsal({ configFile: file, parentDir: root, reportDir: path.join(root, 'reports'), log: () => undefined })
    assert.equal(outcome.report, null)
    assert.match(outcome.refusal ?? '', /--config-file .* was not used: .*owned by uid/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the gate refuses a report whose configuration digest is not an export of the serving container', () => {
  const run = (config: unknown) => assessRehearsalReport({ digest: { ok: true }, parsed: greenRehearsal({ config: config as never }), location: '/x' }, NOW, GATE_BUILD, GATE_BINDING)
  assert.equal(run({ ...GATE_CONFIG, source: 'export' }).kind, 'pass', 'control')
  const shell = run({ ...GATE_CONFIG, source: 'process-env' })
  assert.equal(shell.kind, 'fail')
  assert.match(JSON.stringify(shell), /rehearsal's own shell environment, not an export/)
  assert.equal(run({ digest: GATE_CONFIG.digest, keys: GATE_CONFIG.keys }).kind, 'fail', 'no source recorded')
  assert.equal(run({ ...GATE_CONFIG, source: 'nonsense' }).kind, 'fail')
})

test('release comparison: the rehearsed commit must be the release the container was built from', () => {
  const slot = { source: 'slot' as const, slot: 'blue' as const, release: SHA_A, buildId: 'Xk3pQ9aLmN2vB7' }
  assert.equal(compareRelease(SHA_A, slot), null)
  assert.match(compareRelease(SHA_B, slot)!, /source commit b+, but the serving container was built from release a+/)
  assert.ok(compareRelease(undefined, slot))
  assert.ok(compareRelease('abc', slot))
})

test('docker child environment passes the docker client settings through and nothing else', () => {
  const env = dockerChildEnv({ PATH: '/bin', HOME: '/root', DOCKER_HOST: 'unix:///run/user/1/docker.sock', DOCKER_CONTEXT: 'c', DOCKER_CONFIG: '/x', XDG_RUNTIME_DIR: '/run/user/1', DATABASE_URL: 'postgres://secret', AUTH_SECRET: 's' })
  assert.deepEqual(Object.keys(env).sort(), ['DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_HOST', 'HOME', 'PATH', 'XDG_RUNTIME_DIR'])
})

test('container environment parsing keeps the listed keys and drops the rest', () => {
  assert.deepEqual(parseContainerEnv(JSON.stringify(['A=1', 'IMS_INSTANCE_ROLE=production', 'XERO_REQUIRE_DEMO_ORG='])), { IMS_INSTANCE_ROLE: 'production', XERO_REQUIRE_DEMO_ORG: '' })
  assert.throws(() => parseContainerEnv('{}'), /list of KEY=value/)
})

test('config file: literal round trip, listed keys only, a foreign or duplicated key refused', () => {
  const env = { IMS_INSTANCE_ROLE: 'production', XERO_ALLOWED_TENANT_NAMES: 'A $B `c` "d"', AUTH_SECRET: 'x' }
  const text = renderConfigFile(env)
  assert.ok(!text.includes('AUTH_SECRET'))
  assert.deepEqual(parseConfigFile(text), { IMS_INSTANCE_ROLE: 'production', XERO_ALLOWED_TENANT_NAMES: 'A $B `c` "d"' })
  assert.throws(() => parseConfigFile('DATABASE_URL=x\n'), /not one of the keys/)
  assert.throws(() => parseConfigFile('IMS_INSTANCE_ROLE=a\nIMS_INSTANCE_ROLE=b\n'), /twice/)
  assert.throws(() => parseConfigFile('garbage\n'), /not KEY=value/)
  assert.equal(readConfigIdentity(parseConfigFile(text)).digest, readConfigIdentity(env).digest, 'the export digests the same as the container env it came from')
})

test('the gate refuses: release sha mismatch, container env differing from the rehearsed config, unreadable deployment; the control passes', () => {
  const run = (over: Parameters<typeof greenRehearsal>[0], binding: GateBinding = GATE_BINDING) => assessRehearsalReport({ digest: { ok: true }, parsed: greenRehearsal(over), location: '/x' }, NOW, GATE_BUILD, binding)
  const deployed = GATE_BINDING.deployment as { artefact: typeof GATE_ARTEFACT; config: typeof GATE_CONFIG }
  assert.equal(run({}).kind, 'pass', 'control')
  // The deployed image was built from another commit than the one rehearsed (and than the checkout the rehearsal ran in).
  const otherRelease = run({}, { deployment: { ...deployed, artefact: { ...GATE_ARTEFACT, release: SHA_B } } })
  assert.equal(otherRelease.kind, 'fail')
  assert.match(JSON.stringify(otherRelease), /source commit a+, but the serving container was built from release b+/)
  // Same release and BUILD_ID, but the container's environment is not the one rehearsed with.
  const containerEnv = readConfigIdentity({ IMS_INSTANCE_ROLE: 'production', PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero', XERO_ACCOUNTING_OUTBOX_ENABLED: 'true' })
  const cfg = run({}, { deployment: { ...deployed, config: containerEnv } })
  assert.equal(cfg.kind, 'fail')
  assert.match(JSON.stringify(cfg), /SERVING container's environment in PRODUCER_HOLD_ENFORCED_DESTINATIONS, XERO_ACCOUNTING_OUTBOX_ENABLED/)
  assert.doesNotMatch(JSON.stringify(cfg), /IMS_INSTANCE_ROLE|"xero"|true/)
  assert.equal(run({ config: undefined as never }).kind, 'fail')
  assert.match(JSON.stringify(run({ config: undefined as never })), /no configuration digest/)
  assert.match(JSON.stringify(run({ schemaVersion: 2 as never })), /predates the build artefact and configuration binding/)
  // A rehearsal on an all-unset environment does not pass against a container that sets the keys (the shell-vs-shell hole).
  const unset = run({ config: readConfigIdentity({}) })
  assert.equal(unset.kind, 'fail')
  // The served slot cannot be established (served slot differs from deploy/current, docker down, ...): UNREADABLE, never a pass.
  const unreadable = run({}, { deployment: { unreadable: 'nginx serves the blue slot but /srv/ims/deploy/current names green' } })
  assert.equal(unreadable.kind, 'unreadable')
  assert.match(JSON.stringify(unreadable), /nginx serves the blue slot/)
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
