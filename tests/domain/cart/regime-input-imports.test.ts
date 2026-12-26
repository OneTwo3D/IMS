import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'

import ts from 'typescript'

/** `regime-input.ts` is pure: nothing it loads can reach a network. Its imports are followed as they are loaded, so type imports are left out. */
const ROOT = resolve(__dirname, '../../..')

function loadedBy(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  return source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return []
    const from = statement.moduleSpecifier
    if (!from || !ts.isStringLiteral(from)) return []
    if (ts.isExportDeclaration(statement)) {
      const named = statement.exportClause && ts.isNamedExports(statement.exportClause) ? statement.exportClause.elements : null
      return statement.isTypeOnly || named?.every((element) => element.isTypeOnly) ? [] : [from.text]
    }
    const clause = statement.importClause
    if (!clause) return [from.text]
    const named = clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null
    return clause.isTypeOnly || (!clause.name && named?.every((element) => element.isTypeOnly)) ? [] : [from.text]
  })
}

/** The file of an import of this repository; null for a package. */
function fileOf(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.') && !specifier.startsWith('@/')) return null
  const base = specifier.startsWith('@/') ? join(ROOT, specifier.slice(2)) : resolve(dirname(from), specifier)
  const found = [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base].find((path) => /\.[cm]?[jt]sx?$/.test(path) && existsSync(path))
  assert.ok(found, `${specifier} of ${relative(ROOT, from)} was not found`)
  return found
}

test('loading regime-input.ts loads no HTTP client', () => {
  const start = join(ROOT, 'lib/domain/cart/checkout/regime-input.ts')
  const seen = new Set([start])
  const packages = new Set<string>()
  for (const file of seen) {
    for (const specifier of loadedBy(file)) {
      const next = fileOf(file, specifier)
      if (next === null) packages.add(specifier)
      else if (!next.includes('/app/generated/')) seen.add(next)
    }
  }
  const files = [...seen].map((file) => relative(ROOT, file))
  assert.ok(files.includes('lib/domain/cart/providers/business-id-format.ts'), 'the walk follows the imports')
  assert.ok(!files.includes('lib/security/connector-fetch.ts'), files.join('\n'))
  assert.deepEqual([...packages].filter((name) => /^(node:)?(http|https|net|tls|dns)$|^undici$/.test(name)), [])
})
