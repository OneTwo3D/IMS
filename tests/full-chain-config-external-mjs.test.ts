import assert from 'node:assert/strict'
import { readdirSync, statSync } from 'node:fs'
import { join, matchesGlob, relative } from 'node:path'
import { test } from 'node:test'

import fullChainConfig from '../playwright.full-chain.config'

// Regression guard: Playwright's transform cache is keyed by file and shared between the main
// process and the workers, so a `.mjs` that tsx turned into a CJS IIFE in one process is served to
// the other's ESM loader ("does not provide an export named 'pgConnectionConfig'"). The full-chain
// config therefore must keep every `lib/**/*.mjs` out of Playwright's transform.

function mjsFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) mjsFiles(p, out)
    else if (name.endsWith('.mjs')) out.push(p)
  }
  return out
}

test('full-chain config leaves every lib .mjs untransformed by Playwright', () => {
  const root = join(__dirname, '..')
  const external = (fullChainConfig as { build?: { external?: string[] } }).build?.external ?? []
  assert.ok(external.length > 0, 'build.external must be set')
  const files = mjsFiles(join(root, 'lib'))
  assert.ok(files.some((f) => f.endsWith('database-url-schema.mjs')))
  for (const f of files) {
    const abs = f
    assert.ok(
      external.some((g) => matchesGlob(abs, g)),
      `${relative(root, f)} is not covered by playwright.full-chain.config.ts build.external`,
    )
  }
})
