/**
 * THE SHADOW-RECORD CENSUS: EVERY SITE THAT WRITES A SHADOW SAYS WHAT HAPPENS WHEN THAT WRITE FAILS.
 *
 * A producer that the hold keeps from sending records a row in `outbound_shadow_writes` (recordOutboundShadow, and
 * attachShadowSyncLog to link it to a sync row). A failed shadow write is lost evidence, and `npm run outbound:status`
 * counts it (exit `shadow-unrecorded`) only when the failing site calls `reportUnrecordedShadow`
 * (lib/domain/outbound-shadow/unrecorded.ts). A site that does not is invisible: the installation can look clean while it
 * is losing evidence.
 *
 * Rule: every CALL of a shadow-write primitive, in app/, lib/, scripts/ and components/, must be in a top-level declaration
 * that ALSO calls `reportUnrecordedShadow` inside a `catch` clause, positioned after the shadow-write call; OR the
 * (file, top-level declaration, primitive) is declared in SHADOW_RECORD_DECLARATIONS with a reason (for example: the
 * failure aborts the surrounding transaction, so nothing is retired without its evidence). Reconciliation is both ways: a
 * site neither wired nor declared is red; a declaration with no matching call, or for a site that is wired after all, is red.
 *
 * Syntactic like the rest of the census: it matches the primitive by callee name (a bare call or a member call) and does
 * not see an alias or a function passed on as a value.
 */
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

import { SOURCE_ROOTS, walk } from './producer-census'

export const SHADOW_WRITE_PRIMITIVES = ['recordOutboundShadow', 'attachShadowSyncLog'] as const
export const SHADOW_REPORT_FUNCTION = 'reportUnrecordedShadow'
const MIN_REASON = 15

export type ShadowRecordDeclaration = { file: string; decl: string; primitive: string; reason: string }

export type ShadowRecordSite = { key: string; file: string; line: number; decl: string; primitive: string; wired: boolean }

function declName(node: ts.Node): string {
  if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) return node.name.text
  if (ts.isVariableStatement(node)) {
    const first = node.declarationList.declarations[0]
    if (first && ts.isIdentifier(first.name)) return first.name.text
  }
  return '(top-level)'
}

function calleeName(call: ts.CallExpression): string | null {
  let e: ts.Expression = call.expression
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression
  if (ts.isIdentifier(e)) return e.text
  if (ts.isPropertyAccessExpression(e)) return e.name.text
  return null
}

/** Every shadow-write call in one file, and whether its top-level declaration reports a failed write from a catch clause after it. */
export function scanShadowRecordSites(text: string, file: string): ShadowRecordSite[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const out: ShadowRecordSite[] = []
  for (const statement of sf.statements) {
    const decl = declName(statement)
    const calls: Array<{ name: string; pos: number; inCatch: boolean; line: number }> = []
    const visit = (node: ts.Node, inCatch: boolean) => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node)
        if (name) calls.push({ name, pos: node.getStart(sf), inCatch, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 })
      }
      ts.forEachChild(node, (child) => visit(child, inCatch || ts.isCatchClause(child)))
    }
    visit(statement, false)
    const ordinals = new Map<string, number>()
    for (const call of calls) {
      if (!(SHADOW_WRITE_PRIMITIVES as readonly string[]).includes(call.name)) continue
      const n = (ordinals.get(call.name) ?? 0) + 1
      ordinals.set(call.name, n)
      const wired = calls.some((other) => other.name === SHADOW_REPORT_FUNCTION && other.inCatch && other.pos > call.pos)
      out.push({ key: `${file}::${decl}::${call.name}#${n}`, file, line: call.line, decl, primitive: call.name, wired })
    }
  }
  return out
}

export type ShadowRecordCounts = { filesScanned: number; sites: number; wired: number; declared: number }

export function shadowRecordFindings(
  sites: readonly ShadowRecordSite[],
  declarations: readonly ShadowRecordDeclaration[],
): { failures: string[]; counts: Omit<ShadowRecordCounts, 'filesScanned'> } {
  const failures: string[] = []
  const declKey = (d: { file: string; decl: string; primitive: string }) => `${d.file}::${d.decl}::${d.primitive}`
  const declared = new Map<string, ShadowRecordDeclaration>()
  for (const d of declarations) {
    if (declared.has(declKey(d))) failures.push(`SHADOW-RECORD DUPLICATE DECLARATION ${declKey(d)}. Remove one entry from scripts/producer-census-declarations.ts.`)
    declared.set(declKey(d), d)
    if (typeof d.reason !== 'string' || d.reason.trim().length < MIN_REASON) failures.push(`SHADOW-RECORD ${declKey(d)}: the reason is missing or shorter than ${MIN_REASON} characters.`)
  }
  let wired = 0
  let declaredSites = 0
  const used = new Set<string>()
  const staleReported = new Set<string>()
  for (const site of sites) {
    const key = declKey(site)
    const d = declared.get(key)
    if (d) used.add(key)
    if (site.wired) {
      wired++
      if (d && !staleReported.has(key)) {
        staleReported.add(key)
        failures.push(`SHADOW-RECORD STALE DECLARATION ${key}: the site calls ${SHADOW_REPORT_FUNCTION} from a catch clause after all. Delete it from scripts/producer-census-declarations.ts.`)
      }
    } else if (d) declaredSites++
    else {
      failures.push(
        `SHADOW-RECORD NEW SITE ${site.key} (${site.file}:${site.line}) calls ${site.primitive} but ${site.decl} never calls ${SHADOW_REPORT_FUNCTION} inside a catch clause after it, `
        + 'so a failed shadow write there is invisible to `npm run outbound:status` (shadow-unrecorded).\n'
        + `    Call ${SHADOW_REPORT_FUNCTION}({ destination, operation, subject, error }) in the catch of the shadow write, or declare { file: '${site.file}', decl: '${site.decl}', primitive: '${site.primitive}', reason } in SHADOW_RECORD_DECLARATIONS (scripts/producer-census-declarations.ts) saying why a failed write cannot be lost evidence.`,
      )
    }
  }
  for (const key of declared.keys()) {
    if (!used.has(key)) failures.push(`SHADOW-RECORD STALE DECLARATION ${key}: no call site matches it. Delete it from scripts/producer-census-declarations.ts.`)
  }
  return { failures, counts: { sites: sites.length, wired, declared: declaredSites } }
}

export function runShadowRecordCensus(root: string, declarations: readonly ShadowRecordDeclaration[]): { failures: string[]; counts: ShadowRecordCounts } {
  const files = SOURCE_ROOTS.flatMap((r) => walk(join(root, r)))
  const sites: ShadowRecordSite[] = []
  for (const abs of files) {
    const text = readFileSync(abs, 'utf8')
    if (!SHADOW_WRITE_PRIMITIVES.some((n) => text.includes(n))) continue
    sites.push(...scanShadowRecordSites(text, relative(root, abs).split('\\').join('/')))
  }
  const result = shadowRecordFindings(sites, declarations)
  const failures = [...result.failures]
  // A census that found no site proves nothing: with the tree reached, the seam sites at least are there.
  if (files.length >= 800 && result.counts.wired === 0) failures.push('SUBJECT NOT REACHED: the shadow-record census found no wired shadow-write site on this tree.')
  return { failures, counts: { filesScanned: files.length, ...result.counts } }
}

export function formatShadowRecordCounts(c: ShadowRecordCounts): string {
  return `producer census: shadow-write sites ${c.sites}: ${c.wired} report a failed write (${SHADOW_REPORT_FUNCTION}), ${c.declared} declared with a reason`
}
