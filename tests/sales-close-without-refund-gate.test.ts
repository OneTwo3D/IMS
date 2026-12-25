import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { hasPermission } from '@/lib/permissions'

// "Close without refund" is an order status change: it needs the same permission as the others (sales.process), checked BEFORE anything is read or written.

const source = readFileSync('app/actions/sales.ts', 'utf8')
const body = source.slice(source.indexOf('export async function closeOrderWithoutRefund('))
const action = body.slice(0, body.indexOf('\n}\n'))

test('closeOrderWithoutRefund asks for sales.process before its first database access', () => {
  const gate = action.indexOf("requirePermission('sales.process')")
  assert.ok(gate > 0, 'the action is gated on sales.process')
  assert.ok(gate < action.indexOf('db.'), 'and the gate comes before any db access')
  assert.ok(gate < action.indexOf('closeOrderWithoutRefundInTx'))
})

test('the roles that can change an order status can close without a refund; read-only cannot', () => {
  assert.equal(hasPermission('READONLY', 'sales.process'), false)
  assert.equal(hasPermission('ADMIN', 'sales.process'), true)
})

test('the same action is the only caller of the close and is not exposed with a bypass option', () => {
  assert.doesNotMatch(action, /internalBypassToken|skipPermission/)
  assert.match(action.split('\n')[0], /closeOrderWithoutRefund\(id: string\)/)
})
