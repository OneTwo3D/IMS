// Finds buttons and links whose visible content is only an icon (or an image with an empty alt, or a lone symbol) and
// that have no accessible name. Deliberately conservative: anything that MAY render text (a variable, a function call,
// an unknown component) counts as named, so it can miss a case but does not report a named control.
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const CONTROL = /^(button|a|Button|Link|\w*Trigger)$/
const NAMING = new Set(['aria-label', 'aria-labelledby', 'title'])
const SYMBOLS = /^(?:[×✕✖←→↑↓‹›«»…⋮⋯+−-]|x|X|&times;|&larr;|&rarr;)$/

type Content = 'empty' | 'icon' | 'named'
const combine = (a: Content, b: Content): Content => (a === 'named' || b === 'named' ? 'named' : a === 'icon' || b === 'icon' ? 'icon' : 'empty')

export type Finding = { file: string; line: number; tag: string }

function attrsOf(el: ts.JsxOpeningLikeElement) {
  const names = new Map<string, ts.JsxAttribute>()
  let spread = false
  for (const a of el.attributes.properties) {
    if (ts.isJsxAttribute(a)) names.set(a.name.getText(), a)
    else spread = true
  }
  return { names, spread }
}

function stringValue(a: ts.JsxAttribute | undefined): string | null {
  return a?.initializer && ts.isStringLiteral(a.initializer) ? a.initializer.text : null
}

export function scanSource(file: string, source: string): Finding[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const icons = new Set<string>()
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || (s.moduleSpecifier as ts.StringLiteral).text !== 'lucide-react') continue
    const b = s.importClause?.namedBindings
    if (b && ts.isNamedImports(b)) for (const e of b.elements) if (!e.isTypeOnly) icons.add(e.name.text)
  }

  function expression(e: ts.Expression | undefined): Content {
    if (!e) return 'empty'
    if (ts.isParenthesizedExpression(e)) return expression(e.expression)
    if (ts.isStringLiteralLike(e)) return text(e.text)
    if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return 'empty'
    if (ts.isConditionalExpression(e)) {
      const a = expression(e.whenTrue)
      const b = expression(e.whenFalse)
      // One branch with words does not name the other: `pending ? <Spinner /> : <X />` is icon-only either way.
      if (a === 'icon' || b === 'icon') return 'icon'
      return combine(a, b)
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return expression(e.right)
    if (ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)) return node(e)
    return 'named'
  }

  function text(raw: string): Content {
    const t = raw.trim()
    return t === '' ? 'empty' : SYMBOLS.test(t) ? 'icon' : 'named'
  }

  function children(list: ts.NodeArray<ts.JsxChild>): Content {
    return list.reduce<Content>((acc, c) => combine(acc, node(c)), 'empty')
  }

  function node(n: ts.JsxChild | ts.Expression): Content {
    if (ts.isJsxText(n)) return text(n.text)
    if (ts.isJsxExpression(n)) return expression(n.expression)
    if (ts.isJsxFragment(n)) return children(n.children)
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
      const open = ts.isJsxElement(n) ? n.openingElement : n
      const tag = open.tagName.getText()
      const { names, spread } = attrsOf(open)
      if (names.has('aria-hidden')) return 'icon'
      if (icons.has(tag) || tag === 'svg' || /^[A-Z]\w*Icon$|^Icon$/.test(tag)) {
        return names.has('aria-label') || names.has('aria-labelledby') ? 'named' : 'icon'
      }
      if (tag === 'img' || tag === 'Image') return stringValue(names.get('alt')) === '' ? 'icon' : 'named'
      if (spread || names.has('aria-label')) return 'named'
      // An unknown component may render words of its own.
      if (!/^[a-z]/.test(tag)) return 'named'
      return ts.isJsxElement(n) ? children(n.children) : 'empty'
    }
    return 'named'
  }

  const findings: Finding[] = []
  const renderValues = new Set<ts.Node>()
  function visit(n: ts.Node) {
    if ((ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) && !renderValues.has(n)) {
      const open = ts.isJsxElement(n) ? n.openingElement : n
      const tag = open.tagName.getText()
      const own = attrsOf(open)
      const render = own.names.get('render')?.initializer
      const rendered = render && ts.isJsxExpression(render) ? render.expression : undefined
      let inner: ReturnType<typeof attrsOf> | undefined
      let renderedContent: Content = 'empty'
      if (rendered && (ts.isJsxElement(rendered) || ts.isJsxSelfClosingElement(rendered))) {
        renderValues.add(rendered)
        inner = attrsOf(ts.isJsxElement(rendered) ? rendered.openingElement : rendered)
        if (ts.isJsxElement(rendered)) renderedContent = children(rendered.children)
      }
      if (CONTROL.test(tag)) {
        const named = own.spread || inner?.spread
          || [...own.names.keys(), ...(inner?.names.keys() ?? [])].some((name) => NAMING.has(name) || name === 'aria-hidden')
        const content = combine(ts.isJsxElement(n) ? children(n.children) : 'empty', renderedContent)
        if (!named && content === 'icon') {
          findings.push({ file, line: sf.getLineAndCharacterOfPosition(open.getStart()).line + 1, tag })
        }
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return findings
}

export function scanTree(root: string, dirs: string[]): Finding[] {
  const out: Finding[] = []
  for (const dir of dirs) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })) {
      if (!entry.endsWith('.tsx') || entry.includes('generated/')) continue
      const path = join(root, dir, entry)
      out.push(...scanSource(relative(root, path), readFileSync(path, 'utf8')))
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
}
