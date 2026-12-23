import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'

/**
 * A local helper that re-uses the name of a shared guard reads like the shared one at every call site,
 * whatever it really checks. No file in app/ or lib/ may declare one.
 */
const ROOT = process.cwd()
const GUARD_MODULE = 'lib/auth/server.ts'

function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

/**
 * Every function lib/auth/server.ts exports, declared there or re-exported, mapped to the module that
 * declares it (the only other place its name may appear in a declaration).
 */
function sharedGuards(): Map<string, string> {
  const names = new Map<string, string>()
  for (const statement of parse(GUARD_MODULE, readFileSync(path.join(ROOT, GUARD_MODULE), 'utf8')).statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      names.set(statement.name.text, GUARD_MODULE)
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      const from = statement.moduleSpecifier as ts.StringLiteral | undefined
      const declaredIn = from ? `${from.text.replace('@/', '')}.ts` : GUARD_MODULE
      for (const element of statement.exportClause.elements) {
        // Lower-case initial: functions, not the error classes.
        if (!element.isTypeOnly && /^[a-z]/.test(element.name.text)) names.set(element.name.text, declaredIn)
      }
    }
  }
  return names
}

/** Local declarations in `source` whose name is in `names`. Imports and destructuring are not declarations. */
function redeclaredNames(file: string, source: string, names: ReadonlySet<string>): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isVariableDeclaration(node) || ts.isMethodDeclaration(node)) &&
      node.name && ts.isIdentifier(node.name) && names.has(node.name.text)
    ) {
      found.push(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(parse(file, source))
  return found
}

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(relative)
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [relative] : []
  })
}

test('the guard list is read from lib/auth/server.ts', () => {
  const names = sharedGuards()
  for (const expected of ['requireAdmin', 'requireFreshAdmin', 'requirePermission', 'requireFreshPermission', 'freshAuthFailureResult']) {
    assert.ok(names.has(expected), `${expected} was not found`)
  }
})

test('the detector sees a shadowing declaration in each form, and ignores imports and calls', () => {
  const names = new Set(['requireFreshAdmin'])
  for (const source of [
    'async function requireFreshAdmin() {}',
    'const requireFreshAdmin = async () => {}',
    'export function outer() { function requireFreshAdmin() {} }',
    'const guards = { async requireFreshAdmin() {} }',
  ]) {
    assert.deepEqual(redeclaredNames('x.ts', source, names), ['requireFreshAdmin'], source)
  }
  assert.deepEqual(redeclaredNames('x.ts', "import { requireFreshAdmin } from '@/lib/auth/server'\nawait requireFreshAdmin()\nconst { requireFreshAdmin: other } = x", names), [])
})

test('no file in app/ or lib/ declares a function under a shared guard name', () => {
  const guards = sharedGuards()
  const names = new Set(guards.keys())
  const offenders = [...sourceFiles('app'), ...sourceFiles('lib')]
    .flatMap((file) => redeclaredNames(file, readFileSync(path.join(ROOT, file), 'utf8'), names)
      .filter((name) => guards.get(name) !== file)
      .map((name) => `${file}: ${name}`))
  assert.deepEqual(offenders, [], 'rename the local helper for what it checks, or use the shared guard')
})
