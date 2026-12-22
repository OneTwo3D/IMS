import path from 'node:path'

import ts from 'typescript'

import { createSourceGraph, type Declaration, type ModuleGraph } from '../security/module-graph'

/**
 * SCOPE DISCOVERY FOR THE PAID-PROVENANCE READER CENSUS — by RESOLVING the detector, not by matching its name.
 *
 * The census used to find the files it is about with a textual direct-call regex on
 * `detectPaymentReversals(`. Two commonplace refactors defeat that, and both recreate the exact
 * sibling-connector defect the census exists to prevent while it stays green:
 *
 *   INDIRECTION  a connector reads the paid sales orders and hands them to a helper that calls the
 *                detector. Only the HELPER matched the regex; the connector file holding the blind
 *                query (paidAt not null, no unregisteredPaidAt select) was never scanned.
 *   ALIASING     `import { detectPaymentReversals as detect }` — the call is `detect(`, no match.
 *
 * So scope is taken from the module graph (tests/security/module-graph.ts, the resolving binder the
 * security scanners use). Starting from the detector's declaration it follows, to a fixpoint:
 *
 *   * any reference to a tainted declaration — a call through any import alias or namespace import, a
 *     re-export chain, or the declaration passed as a value (`orders.filter(detect)`) — puts the FILE in
 *     scope, and
 *   * the top-level declaration that holds the reference becomes tainted in its turn, so a caller of a
 *     wrapper of a wrapper is in scope too.
 *
 * A top-level ALIAS (`export const findReversed = detectPaymentReversals`) is the detector under
 * another name, not a use of it: declaring one puts the file in `reaching` only, while whoever calls
 * or passes the alias is referencing the detector and is `direct`.
 *
 * Unresolvable names are not guessed at: the graph answers null for anything it cannot follow, which
 * here means "not reachable", so the census can only be wider than the text match, never narrower.
 * A dynamic `import('./helper')` of a module holding a tainted declaration counts as reaching it (the
 * cron route in this repo reaches the poller exactly that way). What it still cannot see is dynamic
 * dispatch (`handlers[kind](orders)`, a method on an injected object); that is stated rather than hidden, and the census's own docblock already disclaims it.
 */

export type DetectorSeed = { file: string; name: string }

export type ReversalScope = {
  /** Files that use the detector itself — directly, aliased, through a namespace or a re-export. Declaring an alias is not a use. */
  direct: string[]
  /** `direct` plus every file that reaches the detector through a wrapper, to any depth. */
  reaching: string[]
}

/** `alias`: the reference is the whole initializer of a top-level `const alias = ...`. */
type Ref = { file: string; holders: string[]; target: Declaration; alias?: string }
/** `await import('./x')` / `import('./x').then(...)`: the module is reachable but no single name is. */
type DynamicRef = { file: string; holders: string[]; targetFile: string }

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

function resolveSpecifier(files: Set<string>, from: string, spec: string): string | null {
  let base: string
  if (spec.startsWith('@/')) base = spec.slice(2)
  else if (spec.startsWith('.')) base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec))
  else return null
  // An explicit extension (`./reversals.mjs`) names the file itself; check it before appending any.
  if (files.has(base)) return base
  for (const ext of EXTENSIONS) {
    if (files.has(base + ext)) return base + ext
    if (files.has(`${base}/index${ext}`)) return `${base}/index${ext}`
  }
  return null
}

/** Names the top-level statement declares: what becomes tainted when a reference sits inside it. */
function declaredNames(statement: ts.Statement): string[] {
  const names: string[] = []
  const isExported = ts.canHaveModifiers(statement)
    && (ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  const isDefault = ts.canHaveModifiers(statement)
    && (ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
  if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))) {
    if (statement.name) names.push(statement.name.text)
    if (isExported && isDefault) names.push('default')
  } else if (ts.isVariableStatement(statement)) {
    const add = (n: ts.BindingName): void => {
      if (ts.isIdentifier(n)) names.push(n.text)
      else for (const el of n.elements) if (!ts.isOmittedExpression(el)) add(el.name)
    }
    for (const d of statement.declarationList.declarations) add(d.name)
  } else if (ts.isExportAssignment(statement)) {
    names.push('default')
  }
  return names
}

function collectRefs(graph: ModuleGraph, file: string, fileSet: Set<string>): { refs: Ref[]; dynamic: DynamicRef[] } {
  const sf = graph.sourceFile(file)
  if (!sf) return { refs: [], dynamic: [] }
  const refs: Ref[] = []
  const dynamic: DynamicRef[] = []
  for (const statement of sf.statements) {
    const holders = declaredNames(statement)
    const consider = (expr: ts.Expression, alias?: string): void => {
      const target = graph.resolveCallTarget(file, expr)
      if (target) refs.push({ file, holders, target, alias })
    }
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = n.arguments[0]
        const targetFile = arg && ts.isStringLiteralLike(arg) ? resolveSpecifier(fileSet, file, arg.text) : null
        if (targetFile) dynamic.push({ file, holders, targetFile })
      } else if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        consider(n.expression)
        // A declaration handed over as a value (`rows.filter(detect)`, `run(detect)`) is a reference.
        for (const arg of n.arguments ?? []) {
          if (ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg) || ts.isElementAccessExpression(arg)) consider(arg)
        }
      } else if (ts.isVariableDeclaration(n) && n.initializer) {
        // `export const findReversed = detectPaymentReversals` — an alias is a reference, and the
        // declaration it creates is tainted through `holders`.
        let init: ts.Expression = n.initializer
        while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isNonNullExpression(init)
          || ts.isSatisfiesExpression(init)) init = init.expression
        if (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
          consider(init, n.parent.parent === statement && ts.isIdentifier(n.name) ? n.name.text : undefined)
        }
      } else if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
        // `{ detect }` / `{ run: detect }` — stored in an object, called later.
        const value = ts.isPropertyAssignment(n) ? n.initializer : n.name
        if (ts.isIdentifier(value)) consider(value)
      }
      ts.forEachChild(n, visit)
    }
    visit(statement)
  }
  return { refs, dynamic }
}

export function reversalScope(graph: ModuleGraph, seed: DetectorSeed): ReversalScope {
  const fileSet = new Set(graph.files())
  const collected = graph.files().map((file) => collectRefs(graph, file, fileSet))
  const refs = collected.flatMap((c) => c.refs)
  const dynamicRefs = collected.flatMap((c) => c.dynamic)
  const tainted = new Set<string>([`${seed.file}::${seed.name}`])
  const direct = new Set<string>()
  const reaching = new Set<string>()

  // The detector's own name plus every top-level alias of it, and of those aliases.
  const detectorNames = new Set<string>(tainted)
  const aliasFiles = new Set<string>()
  for (let grew = true; grew;) {
    grew = false
    for (const r of refs) {
      if (r.alias === undefined || !detectorNames.has(`${r.target.file}::${r.target.name}`)) continue
      const key = `${r.file}::${r.alias}`
      if (!detectorNames.has(key)) { detectorNames.add(key); aliasFiles.add(r.file); grew = true }
    }
  }
  for (const r of refs) {
    if (r.alias === undefined && detectorNames.has(`${r.target.file}::${r.target.name}`)) direct.add(r.file)
  }
  // The name a dynamic import binds is not followed, so importing an alias's module that way counts as
  // using the detector: otherwise neither file would be held to the direct rule.
  for (const d of dynamicRefs) {
    if (aliasFiles.has(d.targetFile)) direct.add(d.file)
  }

  let changed = true
  while (changed) {
    changed = false
    for (const r of refs) {
      if (!tainted.has(`${r.target.file}::${r.target.name}`)) continue
      reaching.add(r.file)
      for (const holder of r.holders) {
        const key = `${r.file}::${holder}`
        if (!tainted.has(key)) { tainted.add(key); changed = true }
      }
    }
    // A dynamic import of a module that holds ANY tainted declaration reaches it. The binding it hands
    // back (`const { poll } = await import(...)`) is not followed name by name, so this is deliberately
    // the wider answer: the importing file is in scope and its holders are tainted.
    const taintedFiles = new Set([...tainted].map((k) => k.slice(0, k.indexOf('::'))))
    for (const d of dynamicRefs) {
      if (!taintedFiles.has(d.targetFile)) continue
      reaching.add(d.file)
      for (const holder of d.holders) {
        const key = `${d.file}::${holder}`
        if (!tainted.has(key)) { tainted.add(key); changed = true }
      }
    }
  }
  for (const f of direct) reaching.add(f)
  return { direct: [...direct].sort(), reaching: [...reaching].sort() }
}

/** Convenience for fixtures: a scope over an in-memory set of sources. */
export function reversalScopeOfSources(sources: Record<string, string>, seed: DetectorSeed): ReversalScope {
  return reversalScope(createSourceGraph(sources), seed)
}
