/**
 * THE SYMLINKED-ROOT GATE IS ONE DEFINITION, AND ALL THREE ENTRYPOINTS CALL IT
 *
 * install.sh refuses a symlinked state/application/log root at pre-flight, before anything is
 * created. update.sh and deploy.sh carried the refusal's two helpers byte for byte and never the
 * gate itself, although both create and write into the same roots as root (the cutover state
 * directory defaults to the data directory). The gate and the entry that follows it now live in
 * scripts/lib/cutover-namespace.sh, which all three source, and each entrypoint calls the gate
 * before its first change.
 *
 * What is measured here: the census (one definition, in the library, none in an entrypoint), the
 * order (the gate runs before the cutover lock is taken, which is each entrypoint's first
 * change), and the behaviour of the shipped gate against a real planted symlink.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { shellConstant, shellFunction, shellFunctionDefinitions } from './shell-symbol.ts'
import { createTempDirSync } from './temp-dir.ts'

const REPO = process.cwd()
const LIB_PATH = 'scripts/lib/cutover-namespace.sh'
const LIB = readFileSync(join(REPO, LIB_PATH), 'utf8')
const ENTRYPOINTS = ['install', 'update', 'deploy'].map((name) => ({
  name: `scripts/${name}.sh`,
  source: readFileSync(join(REPO, `scripts/${name}.sh`), 'utf8'),
}))

const OWNED = ['refuse_symlinked_root', 'service_root_entry_kind', 'pin_service_root_parent', 'require_real_service_root', 'enter_service_root'] as const

test('the root gate and its helpers are defined once, in the library, and in no entrypoint', () => {
  for (const name of OWNED) {
    assert.equal(shellFunctionDefinitions(LIB, name, LIB_PATH).length, 1, `${name}() must be defined exactly once, in ${LIB_PATH}`)
    for (const entry of ENTRYPOINTS) {
      assert.equal(shellFunctionDefinitions(entry.source, name, entry.name).length, 0,
        `${entry.name} must not carry its own ${name}() — a second copy is how update.sh and deploy.sh came to lack the gate`)
    }
  }
  for (const decl of ['SERVICE_ROOT_APPROVED', 'SERVICE_ROOT_FD']) {
    assert.match(LIB, new RegExp(`^declare -A ${decl}=\\(\\)$`, 'm'), `the library must declare ${decl}`)
    for (const entry of ENTRYPOINTS) {
      assert.ok(!new RegExp(`^declare -A ${decl}=`, 'm').test(entry.source), `${entry.name} must not redeclare ${decl}`)
    }
  }
})

/** The call statements each entrypoint must make, as roots it writes into as root. */
const REQUIRED_GATES: Record<string, string[]> = {
  'scripts/update.sh': ['${APP_DIR}', '${DATA_DIR}', '${CUTOVER_STATE_DIR}'],
  'scripts/deploy.sh': ['${CUTOVER_STATE_DIR}'],
}

for (const [name, roots] of Object.entries(REQUIRED_GATES)) {
  test(`${name} gates its roots before it takes the cutover lock or changes anything`, () => {
    const entry = ENTRYPOINTS.find((e) => e.name === name)!
    const lines = entry.source.split('\n')
    const preflight = lines.findIndex((l) => l === 'CURRENT_STEP="preflight"')
    assert.ok(preflight > 0, `${name} must have its preflight phase`)
    const lockCall = lines.findIndex((l, i) => i > preflight && l.trim() === 'acquire_cutover_lock')
    assert.ok(lockCall > preflight, `${name} must take the cutover lock in preflight`)
    for (const root of roots) {
      const at = lines.findIndex((l, i) => i > preflight && l.trim().startsWith(`require_real_service_root "${root}"`))
      assert.ok(at > preflight && at < lockCall,
        `${name} must call require_real_service_root "${root}" in preflight, before acquire_cutover_lock (found at line ${at + 1}, lock at ${lockCall + 1})`)
    }
  })
}

function rig(body: string, vars: string): string {
  return [
    'set -uo pipefail',
    'error() { printf "ERROR: %s\\n" "$*" >&2; }',
    'die() { error "$*"; exit 1; }',
    shellConstant(LIB, 'SERVICE_ROOT_APPROVED', LIB_PATH),
    shellConstant(LIB, 'SERVICE_ROOT_FD', LIB_PATH),
    ...['refuse_symlinked_root', 'service_root_entry_kind', 'pin_service_root_parent', 'require_real_service_root']
      .map((n) => shellFunction(LIB, n, LIB_PATH)),
    vars,
    body,
  ].join('\n')
}

function run(script: string, t: import('node:test').TestContext) {
  const dir = createTempDirSync('ims-rlon-', t)
  const file = join(dir, 'rig.sh')
  writeFileSync(file, script)
  const r = spawnSync('bash', [file], { encoding: 'utf8', cwd: REPO, timeout: 30_000 })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

test('the shipped gate refuses a symlinked state root and says nothing was changed', (t) => {
  const base = createTempDirSync('ims-rlon-roots-', t)
  const real = join(base, 'elsewhere')
  const link = join(base, 'state')
  mkdirSync(real)
  symlinkSync(real, link)
  const r = run(rig(`require_real_service_root "\${DATA_DIR}" "the state directory"; echo REACHED`, `DATA_DIR=${JSON.stringify(link)}`), t)
  assert.equal(r.status, 1, r.stderr)
  assert.ok(!r.stdout.includes('REACHED'), 'the run must end at the gate')
  assert.ok(r.stderr.includes('is a symbolic link'), r.stderr)
  assert.match(r.stderr, /nothing has been (created|changed)/i)
  assert.equal(existsSync(join(real, 'anything')), false)
})

test('the shipped gate accepts a real directory and an absent one', (t) => {
  const base = createTempDirSync('ims-rlon-ok-', t)
  mkdirSync(join(base, 'state'))
  const r = run(rig(`require_real_service_root "\${DATA_DIR}" "the state directory"; require_real_service_root "\${NEW_DIR}" "a first install"; echo REACHED`,
    `DATA_DIR=${JSON.stringify(join(base, 'state'))}\nNEW_DIR=${JSON.stringify(join(base, 'fresh'))}`), t)
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.stdout.includes('REACHED'))
  assert.equal(existsSync(join(base, 'fresh')), false, 'the gate must not create the root')
})
