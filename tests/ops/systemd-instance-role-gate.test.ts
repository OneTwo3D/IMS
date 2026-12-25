import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// systemd applies EnvironmentFile= AFTER Environment=, so a `IMS_INSTANCE_ROLE=production` line in a copied or example .env beats the
// unit's `Environment=IMS_INSTANCE_ROLE=stage` (observed on stage). Each unit therefore carries an ExecStartPre that refuses to start
// when the EFFECTIVE role is not the unit's own. These tests run that exact command through sh, with systemd's `$$` -> `$` unescaping.

const UNIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../deploy/systemd')
const units = readdirSync(UNIT_DIR).filter((f) => f.endsWith('.service'))

function parse(unit: string) {
  const text = readFileSync(path.join(UNIT_DIR, unit), 'utf8')
  const lines = text.split('\n')
  const role = lines.find((l) => l.startsWith('Environment=IMS_INSTANCE_ROLE='))?.split('=')[2]
  const pre = lines.filter((l) => l.startsWith('ExecStartPre=/bin/sh -c '))
  return { text, lines, role, pre }
}

test('every unit that declares a role has exactly one role gate for the SAME role, ahead of ExecStart', () => {
  let checked = 0
  for (const unit of units) {
    const { lines, role, pre } = parse(unit)
    if (!role) continue
    checked += 1
    assert.equal(pre.length, 1, `${unit}: one role gate`)
    assert.match(pre[0]!, new RegExp(`in ${role}\\) ;;`), `${unit}: the gate tests for ${role}`)
    const gateAt = lines.indexOf(pre[0]!)
    const startAt = lines.findIndex((l) => l.startsWith('ExecStart='))
    assert.ok(gateAt > 0 && startAt > gateAt, `${unit}: the gate runs before ExecStart`)
  }
  assert.ok(checked >= 3, 'the stage, stage-dev and e2e units are all covered')
})

test('the role gate passes only when the effective role is the unit role (a .env that overrides the unit is refused)', () => {
  for (const unit of units) {
    const { role, pre } = parse(unit)
    if (!role) continue
    const command = pre[0]!.slice('ExecStartPre=/bin/sh -c '.length)
    const script = command.replace(/^'|'$/g, '').replaceAll('$$', '$')
    const run = (env: Record<string, string>) => spawnSync('/bin/sh', ['-c', script], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' })
    const own = run({ IMS_INSTANCE_ROLE: role })
    assert.equal(own.status, 0, `${unit}: its own role passes`)
    for (const other of ['production', 'stage', 'e2e', 'development', '', 'Production', 'stage2', 'stage ', ' e2e']) {
      if (other.toLowerCase() === role) continue
      if (other === role) continue
      const refused = run({ IMS_INSTANCE_ROLE: other })
      assert.equal(refused.status, 1, `${unit}: role [${other}] must be refused`)
      assert.match(refused.stderr, /refusing to start/)
      assert.match(refused.stderr, new RegExp(`IMS_INSTANCE_ROLE is \\[${other}\\]`))
    }
    // the application lowercases the role (readInstanceIdentity), so a differently-cased own role is the same role to the gate too
    assert.equal(run({ IMS_INSTANCE_ROLE: role.toUpperCase() }).status, 0, `${unit}: ${role.toUpperCase()} is the unit's own role`)
    assert.equal(run({}).status, 1, `${unit}: an unset role is refused (the unit's Environment= always sets it, so unset means a broken manager)`)
  }
})
