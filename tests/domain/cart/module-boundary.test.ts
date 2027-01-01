import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

// The folder itself: followed by a slash, a file extension or nothing, so a sibling such as domain/cartons is not it.
const pointsIntoCart = (specifier: string) => /(^|\/)domain\/cart($|\/|\.[cm]?[jt]sx?$)/.test(specifier)

test('the matcher takes the cart folder and nothing beside it', () => {
  for (const inside of ['@/lib/domain/cart', '@/lib/domain/cart/settings', '/repo/lib/domain/cart.ts', '../domain/cart/quote/types']) {
    assert.equal(pointsIntoCart(inside), true, inside)
  }
  for (const beside of ['@/lib/domain/cartons', '@/lib/domain/cart-reference', '/repo/lib/domain/cartons/pack', '@/lib/subdomain/cart']) {
    assert.equal(pointsIntoCart(beside), false, beside)
  }
})

// The cart engine may import IMS domain code; nothing else under lib/ may import it. ESLint refuses the alias form; this test reads every
// module specifier, so a relative path into the folder is refused too. A comment may name the path.
test('no code under lib/ outside lib/domain/cart imports the cart engine', () => {
  const lib = path.join(process.cwd(), 'lib')
  const cart = path.join(lib, 'domain', 'cart')
  const importers: string[] = []
  let scanned = 0
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (['node_modules', 'generated'].includes(name)) continue
      const full = path.join(dir, name)
      if (full === cart) continue
      if (statSync(full).isDirectory()) { walk(full); continue }
      if (!/\.(ts|tsx|mjs|js)$/.test(name)) continue
      scanned += 1
      for (const { fileName } of ts.preProcessFile(readFileSync(full, 'utf8'), true, true).importedFiles) {
        const specifier = fileName.startsWith('.') ? path.resolve(path.dirname(full), fileName) : fileName
        if (pointsIntoCart(specifier)) importers.push(`${path.relative(process.cwd(), full)}: ${fileName}`)
      }
    }
  }
  walk(lib)
  assert.ok(scanned > 500, `the scan must be non-vacuous (scanned ${scanned})`)
  assert.deepEqual(importers, [])
})
