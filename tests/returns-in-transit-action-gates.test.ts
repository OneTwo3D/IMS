import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

// The write-off moves money, so it needs the dedicated returns.write_off permission (ADMIN, MANAGER, FINANCE); the list needs stock_control OR returns.write_off. Doubles only: no database, no network.

let role = 'ADMIN'
const calls: string[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      returnExpectation: { findUnique: async () => { calls.push('returnExpectation.findUnique'); return null } },
      $transaction: async () => { calls.push('$transaction'); return null },
    },
  },
})
mock.module('@/lib/auth/server', {
  namedExports: {
    requireAuth: async () => ({ user: { id: 'u1', role } }),
    requirePermission: async (permission: string) => {
      const { hasPermission } = await import('@/lib/permissions')
      calls.push(`requirePermission:${permission}`)
      if (!hasPermission(role, permission as never)) throw new Error(`Forbidden: missing permission ${permission}`)
      return { user: { id: 'u1', role } }
    },
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })
mock.module('@/lib/domain/sales/return-expectation-receipt', { namedExports: { readReceiptAccounting: async () => ({ connector: null, syncEnabled: false }) } })
mock.module('@/lib/domain/sales/allocation-service', { namedExports: { lockSalesOrder: async () => undefined } })
mock.module('@/lib/domain/sales/return-expectation-writeoff', {
  namedExports: {
    WRITE_OFF_REASON_MAX_LENGTH: 500,
    WRITE_OFF_REASON_MIN_LENGTH: 5,
    describeWriteOffRefusal: () => null,
    listReturnsInTransit: async () => { calls.push('listReturnsInTransit'); return { rows: [], alertDays: 30, totals: { lines: 0, qtyInTransit: { toString: () => '0' }, valueInTransit: { toFixed: () => '0.00' }, overdueLines: 0 }, truncated: false } },
    writeOffReturnExpectationTx: async () => { calls.push('writeOffReturnExpectationTx') },
  },
})

const valid = { expectationId: 'e1', requestKey: randomUUID(), reason: 'parcel lost in the post', confirm: true, lines: [{ lineId: 'l1', qty: 1 }] }

test('write-off is denied (and touches nothing) unless the role holds returns.write_off', async () => {
  const { writeOffReturnInTransit } = await import('../app/actions/returns-in-transit.ts')
  // WAREHOUSE may adjust stock but not write returns off; READONLY and SUPPLIER hold neither.
  for (const denied of ['WAREHOUSE', 'READONLY', 'SUPPLIER']) {
    role = denied
    calls.length = 0
    await assert.rejects(() => writeOffReturnInTransit(valid), /Forbidden: missing permission/, denied)
    assert.ok(!calls.includes('returnExpectation.findUnique'), `${denied}: the document is never read`)
    assert.ok(!calls.includes('$transaction'), `${denied}: nothing is written`)
  }
  for (const allowed of ['ADMIN', 'MANAGER', 'FINANCE']) {
    role = allowed
    calls.length = 0
    const result = await writeOffReturnInTransit(valid)
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /not found/i, `${allowed}: passes the gate and reaches the document lookup`)
    assert.ok(calls.includes('returnExpectation.findUnique'), allowed)
  }
})

test('FINANCE gets the write-off without any general stock permission', async () => {
  const { hasPermission } = await import('../lib/permissions.ts')
  assert.equal(hasPermission('FINANCE', 'returns.write_off'), true)
  for (const p of ['stock_control', 'stock_control.adjust', 'stock_control.transfer'] as const) assert.equal(hasPermission('FINANCE', p), false, p)
  for (const r of ['ADMIN', 'MANAGER']) {
    assert.equal(hasPermission(r, 'returns.write_off'), true, r)
    assert.equal(hasPermission(r, 'stock_control.adjust'), true, r)
  }
  for (const r of ['WAREHOUSE', 'READONLY', 'SUPPLIER']) assert.equal(hasPermission(r, 'returns.write_off'), false, r)
})

test('write-off needs the confirmation, a reason and a request key', async () => {
  const { writeOffReturnInTransit } = await import('../app/actions/returns-in-transit.ts')
  role = 'ADMIN'
  for (const bad of [{ ...valid, confirm: false }, { ...valid, reason: '   ' }, { ...valid, requestKey: '' }, { ...valid, lines: [] }]) {
    calls.length = 0
    const result = await writeOffReturnInTransit(bad)
    assert.equal(result.success, false)
    assert.ok(!calls.includes('returnExpectation.findUnique'))
  }
})

test('the list needs stock_control or returns.write_off: READONLY is denied, WAREHOUSE reads but cannot write off, FINANCE reads and can', async () => {
  const { getReturnsInTransit } = await import('../app/actions/returns-in-transit.ts')
  role = 'READONLY'
  await assert.rejects(() => getReturnsInTransit({}), /Forbidden/)
  role = 'WAREHOUSE'
  const overview = await getReturnsInTransit({})
  assert.equal(overview.canWriteOff, false)
  role = 'SUPPLIER'
  await assert.rejects(() => getReturnsInTransit({}), /Forbidden/)
  for (const r of ['MANAGER', 'FINANCE', 'ADMIN']) {
    role = r
    assert.equal((await getReturnsInTransit({})).canWriteOff, true, r)
  }
})
