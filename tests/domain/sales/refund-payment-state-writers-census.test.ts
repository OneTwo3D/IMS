import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

/**
 * Two promises of a refund that waits for its payment, held over the whole of app/ and lib/:
 *   - `markRefundSettledTx` (refund-held-entries.ts) is the only write of a refund's `settledAt`;
 *   - no route asks for a waiting refund yet: the option is only passed on by the app action, to an internal caller that sets it.
 */
const sources = (directory: string): string[] => readdirSync(directory).flatMap((name) => {
  const path = join(directory, name)
  if (name === 'generated' || name === 'node_modules') return []
  return statSync(path).isDirectory() ? sources(path) : /\.tsx?$/.test(name) ? [path] : []
})
const files = [...sources('app'), ...sources('lib')]

type Found = { file: string; text: string }

function find(match: (node: ts.Node) => boolean): Found[] {
  const found: Found[] = []
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node) => {
      if (match(node)) found.push({ file, text: node.getText(source) })
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return found
}

const nameOf = (node: ts.ObjectLiteralElementLike) => node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) ? node.name.text : null

/** Whether an object literal is (part of) the argument of a write on `salesOrderRefund` (or of `markRefundSettledTx`). */
function inRefundWrite(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at)) {
      const callee = at.expression.getText()
      if (/(^|\.)salesOrderRefund\.(create|createMany|update|updateMany|upsert)$/.test(callee)) return true
    }
  }
  return false
}

test('only markRefundSettledTx writes SalesOrderRefund.settledAt', () => {
  const writes = find((node) => (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && nameOf(node) === 'settledAt' && inRefundWrite(node))
  assert.deepEqual(writes.map((w) => w.file), ['lib/domain/sales/refund-held-entries.ts'], JSON.stringify(writes))
  // A write through raw SQL would not show as a property: no statement names the column.
  const sql = files.filter((file) => /settled_at[\s\S]{0,80}sales_order_refunds|sales_order_refunds[\s\S]{0,200}settled_at\s*=/.test(readFileSync(file, 'utf8')))
  assert.deepEqual(sql, [])
})

test('only a refund requested from a return case waits for its payment', () => {
  const asks = find((node) => (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && nameOf(node) === 'waitForPayment')
  // The return case asks for it (also for the rest of a part payment), and the app action hands its internal caller's own option to the refund service.
  assert.deepEqual(asks.map((a) => a.file), ['app/actions/sales.ts', 'lib/domain/returns/case-refund-steps.ts', 'lib/domain/returns/case-refund.ts', 'lib/domain/returns/case-shop-payment-rest.ts'], JSON.stringify(asks))
  assert.match(readFileSync('app/actions/sales.ts', 'utf8'), /isInternal && options\?\.waitForPayment === true \? \{ waitForPayment: true \}/)
  const sets = find((node) => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && /\.waitForPayment$/.test(node.left.getText()))
  assert.deepEqual(sets, [])
})
