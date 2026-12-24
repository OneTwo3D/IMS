import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearOtherDefaultReturnWarehouses,
  DEFAULT_RETURN_WAREHOUSE_INDEX,
  evaluateDefaultReturnWarehouse,
  isDefaultReturnWarehouseViolation,
  setDefaultReturnWarehouse,
} from '@/lib/domain/inventory/default-return-warehouse'
import { classifyDefaultReturnWarehouse } from '@/lib/ops/rollout-readiness'
import { refundSyncedNote, recordRefundWithoutReturnWarehouse } from '@/lib/connectors/woocommerce/sync/refund-sync'
import { WMS_OPERATOR_TASK_REASONS, WMS_OPERATOR_TASK_REASON_LABELS } from '@/lib/domain/wms/operator-tasks'

const wh = (code: string, type = 'QUARANTINE', active = true): { id: string; code: string; type: string; active: boolean; availableForSale?: boolean; syncToStore?: boolean } => ({ id: `id-${code}`, code, type, active })

test('verdict: none, several, inactive, ok, and a type warning', () => {
  assert.equal(evaluateDefaultReturnWarehouse([]).status, 'none')
  const several = evaluateDefaultReturnWarehouse([wh('DEFAULT', 'STANDARD'), wh('QAR')])
  assert.equal(several.status, 'multiple')
  assert.match(several.message, /DEFAULT, QAR/)
  assert.match(several.message, /exactly one/)
  assert.equal(evaluateDefaultReturnWarehouse([wh('QAR', 'QUARANTINE', false)]).status, 'inactive')
  const ok = evaluateDefaultReturnWarehouse([wh('QAR')])
  assert.equal(ok.status, 'ok')
  assert.equal(ok.status === 'ok' && ok.typeWarning, null)
  const restock = evaluateDefaultReturnWarehouse([wh('RES', 'RESTOCK')])
  assert.equal(restock.status === 'ok' && restock.typeWarning, null)
  const standard = evaluateDefaultReturnWarehouse([wh('DEFAULT', 'STANDARD')])
  assert.equal(standard.status, 'ok')
  assert.match(standard.status === 'ok' ? standard.typeWarning ?? '' : '', /STANDARD/)
})

test('readiness: zero, several and inactive are blockers; a wrong type is a warning; a good one is silent', () => {
  const sev = (flagged: ReturnType<typeof wh>[]) => classifyDefaultReturnWarehouse(evaluateDefaultReturnWarehouse(flagged)).map((f) => [f.id, f.severity])
  assert.deepEqual(sev([]), [['default-return-warehouse:none', 'blocker']])
  assert.deepEqual(sev([wh('A'), wh('B')]), [['default-return-warehouse:multiple', 'blocker']])
  assert.deepEqual(sev([wh('A', 'QUARANTINE', false)]), [['default-return-warehouse:inactive', 'blocker']])
  assert.deepEqual(sev([wh('A', 'STANDARD')]), [['default-return-warehouse:type', 'warning']])
  assert.deepEqual(sev([wh('A')]), [['default-return-warehouse:condition-check-conflict', 'warning']], 'a quarantine default conflicts with the condition-check switch')
  assert.deepEqual(sev([wh('A', 'RESTOCK')]), [])
  assert.deepEqual(sev([{ ...wh('A', 'RESTOCK'), availableForSale: true }]), [['default-return-warehouse:sellable', 'blocker']], 'sellable default return warehouse blocks')
  assert.deepEqual(sev([{ ...wh('A'), syncToStore: true }]).map((r) => r[0]), ['default-return-warehouse:sellable', 'default-return-warehouse:condition-check-conflict'])
  const named = evaluateDefaultReturnWarehouse([{ ...wh('A'), availableForSale: true, syncToStore: true }])
  assert.match(named.status === 'ok' ? named.sellableMessage ?? '' : '', /Untick "Available for sale" and "Sync to store"/)
})

type Row = { id: string; code: string; defaultReturnWarehouse: boolean; type?: string; active?: boolean }
function fakeTx(rows: Row[]) {
  const activity: Array<Record<string, unknown>> = []
  const updates: Array<Record<string, unknown>> = []
  const tx = {
    warehouse: {
      findMany: async (args: { where: { defaultReturnWarehouse: true; id?: { not: string } } }) => rows.filter((r) => r.defaultReturnWarehouse && (!args.where.id || r.id !== args.where.id.not)).map((r) => ({ id: r.id, code: r.code, name: r.code, type: r.type ?? 'QUARANTINE', active: r.active ?? true })),
      updateMany: async (args: { where: { id: { in: string[] } }; data: { defaultReturnWarehouse: boolean } }) => { updates.push(args); for (const r of rows) if (args.where.id.in.includes(r.id)) r.defaultReturnWarehouse = args.data.defaultReturnWarehouse; return { count: 1 } },
      update: async (args: { where: { id: string }; data: { defaultReturnWarehouse: boolean } }) => { updates.push(args); const r = rows.find((x) => x.id === args.where.id)!; r.defaultReturnWarehouse = args.data.defaultReturnWarehouse; return r },
      findFirst: async (args: { where: { code: { equals: string } } }) => {
        const r = rows.find((x) => x.code.toLowerCase() === args.where.code.equals.toLowerCase())
        return r ? { id: r.id, code: r.code, type: r.type ?? 'QUARANTINE', active: r.active ?? true, defaultReturnWarehouse: r.defaultReturnWarehouse, availableForSale: false, syncToStore: false, isDefault: false, availableForPurchaseOrders: false } : null
      },
    },
    activityLog: { create: async (args: { data: Record<string, unknown> }) => { activity.push(args.data); return args.data } },
    setting: { findUnique: async () => null },
  }
  return { tx, activity, updates, db: { $transaction: async <T>(fn: (t: never) => Promise<T>) => fn(tx as never) } }
}

test('clearOtherDefaultReturnWarehouses clears the others and writes ONE activity row naming the operator and the codes', async () => {
  const rows: Row[] = [{ id: 'a', code: 'DEFAULT', defaultReturnWarehouse: true }, { id: 'b', code: 'QAR', defaultReturnWarehouse: false }, { id: 'c', code: 'OLD', defaultReturnWarehouse: true }]
  const f = fakeTx(rows)
  const cleared = await clearOtherDefaultReturnWarehouses(f.tx as never, { keepId: 'b', keepCode: 'QAR', userId: 'u1', source: 'test' })
  assert.deepEqual(cleared, ['DEFAULT', 'OLD'])
  assert.deepEqual(rows.map((r) => r.defaultReturnWarehouse), [false, false, false])
  assert.equal(f.activity.length, 1)
  assert.equal(f.activity[0].userId, 'u1')
  assert.equal(f.activity[0].action, 'default_return_warehouse_cleared')
  assert.match(String(f.activity[0].description), /DEFAULT, OLD/)
})

test('clearOtherDefaultReturnWarehouses writes nothing when nothing else is flagged', async () => {
  const rows: Row[] = [{ id: 'b', code: 'QAR', defaultReturnWarehouse: true }]
  const f = fakeTx(rows)
  assert.deepEqual(await clearOtherDefaultReturnWarehouses(f.tx as never, { keepId: 'b', keepCode: 'QAR', userId: 'u1', source: 'test' }), [])
  assert.equal(f.activity.length, 0)
  assert.equal(f.updates.length, 0)
})

test('setDefaultReturnWarehouse: a dry run reports and writes nothing; apply clears the others, sets the flag and logs both rows', async () => {
  const mk = (): Row[] => [{ id: 'a', code: 'DEFAULT', type: 'STANDARD', defaultReturnWarehouse: true }, { id: 'b', code: 'QAR', defaultReturnWarehouse: true }]
  const dry = mk()
  const fd = fakeTx(dry)
  const dryResult = await setDefaultReturnWarehouse(fd.db, { code: 'qar', userId: 'u1', source: 'test', dryRun: true })
  assert.deepEqual(dryResult, { ok: true, changed: true, code: 'QAR', type: 'QUARANTINE', clearedCodes: ['DEFAULT'], warning: null })
  assert.equal(fd.updates.length + fd.activity.length, 0)

  const rows = mk()
  const f = fakeTx(rows)
  const result = await setDefaultReturnWarehouse(f.db, { code: 'QAR', userId: 'u1', source: 'test', dryRun: false })
  assert.equal(result.ok && result.changed, true)
  assert.deepEqual(rows.map((r) => [r.code, r.defaultReturnWarehouse]), [['DEFAULT', false], ['QAR', true]])
  assert.deepEqual(f.activity.map((a) => a.action), ['default_return_warehouse_cleared', 'default_return_warehouse_set'])
  assert.ok(f.activity.every((a) => a.userId === 'u1'))

  const again = await setDefaultReturnWarehouse(f.db, { code: 'QAR', userId: 'u1', source: 'test', dryRun: false })
  assert.equal(again.ok && again.changed, false, 'idempotent')
  assert.equal(f.activity.length, 2)
})

test('setDefaultReturnWarehouse refuses an unknown or inactive warehouse and warns on a type returns do not belong in', async () => {
  const f = fakeTx([{ id: 'a', code: 'GONE', defaultReturnWarehouse: false, active: false }, { id: 'b', code: 'MAIN', type: 'STANDARD', defaultReturnWarehouse: false }])
  assert.deepEqual(await setDefaultReturnWarehouse(f.db, { code: 'NOPE', userId: null, source: 't', dryRun: false }), { ok: false, error: 'No warehouse has the code NOPE.' })
  const inactive = await setDefaultReturnWarehouse(f.db, { code: 'GONE', userId: null, source: 't', dryRun: false })
  assert.equal(!inactive.ok && /inactive/.test(inactive.error), true)
  const standard = await setDefaultReturnWarehouse(f.db, { code: 'MAIN', userId: null, source: 't', dryRun: true })
  assert.equal(standard.ok && /STANDARD/.test(standard.warning ?? ''), true)
})

test('the partial unique index violation is recognised by name and by column', () => {
  const byName = { code: 'P2002', meta: { driverAdapterError: { cause: { originalMessage: `duplicate key value violates unique constraint "${DEFAULT_RETURN_WAREHOUSE_INDEX}"`, constraint: { index: DEFAULT_RETURN_WAREHOUSE_INDEX } } } } }
  const byField = { code: 'P2002', meta: { driverAdapterError: { cause: { constraint: { fields: ['"defaultReturnWarehouse"'] } } } } }
  const other = { code: 'P2002', meta: { driverAdapterError: { cause: { constraint: { fields: ['code'] } } } } }
  assert.equal(isDefaultReturnWarehouseViolation(byName), true)
  assert.equal(isDefaultReturnWarehouseViolation(byField), true)
  assert.equal(isDefaultReturnWarehouseViolation(other), false)
  assert.equal(isDefaultReturnWarehouseViolation(new Error('x')), false)
})

test('refund_synced says what happened: with a warehouse, shipped units restocked; without, nothing restocked and no COGS reversed', () => {
  assert.equal(refundSyncedNote(false, false), '(monetary only)')
  assert.match(refundSyncedNote(true, true, { bookedUnits: 2, notBooked: false }), /2 shipped unit\(s\) were restocked into the default return warehouse/)
  const failed = refundSyncedNote(true, true, { bookedUnits: 0, notBooked: true })
  assert.match(failed, /NOT in stock yet.*Retry Accounting/)
  assert.doesNotMatch(failed, /were restocked/)
  assert.match(refundSyncedNote(true, true, { bookedUnits: 0, notBooked: false }), /booked no stock/)
  assert.doesNotMatch(refundSyncedNote(true, true), /were restocked/)
  const split = refundSyncedNote(true, true, { bookedUnits: 1, notBooked: false, cancelledUnits: 2, returnedUnits: 1 })
  assert.match(split, /2 unit\(s\) had not shipped and were cancelled; 1 shipped unit\(s\) were restocked/)
  assert.equal(refundSyncedNote(true, true, { bookedUnits: 0, notBooked: false, cancelledUnits: 2, returnedUnits: 0 }), '(with returned quantity; 2 unit(s) had not shipped and were cancelled)')
  const without = refundSyncedNote(true, false)
  assert.match(without, /NO default return warehouse/)
  assert.match(without, /nothing was restocked/)
  assert.match(without, /no cost of goods sold was reversed/)
  assert.doesNotMatch(without, /only shipped units are restocked/)
})

test('a refund with quantities and no return warehouse writes a WARNING and raises ONE operator task (the same refund twice is one task)', async () => {
  const tasks: Array<Record<string, unknown>> = []
  const keys = new Set<string>()
  const client = { wmsOperatorTask: { createMany: async (args: { data: Array<Record<string, unknown>> }) => { const row = args.data[0]; const key = String(row.contentHash); if (keys.has(key)) return { count: 0 }; keys.add(key); tasks.push(row); return { count: 1 } } } }
  const activity: Array<Record<string, unknown>> = []
  const input = { client: client as never, writeActivity: (async (entry: Record<string, unknown>) => { activity.push(entry) }) as never, orderId: 'so-1', orderNumber: 'WC-1001', externalOrderId: 1001, wcRefundId: 77, amount: '12.00' }
  await recordRefundWithoutReturnWarehouse(input)
  await recordRefundWithoutReturnWarehouse(input)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].reason, 'REFUND_NO_RETURN_WAREHOUSE')
  assert.equal(tasks[0].connector, 'woocommerce')
  assert.equal(activity.length, 2)
  assert.equal(activity[0].level, 'WARNING')
  assert.equal(activity[0].action, 'refund_synced_no_return_warehouse')
  assert.match(String(activity[0].description), /nothing was restocked and no cost of goods sold was reversed/)
  await recordRefundWithoutReturnWarehouse({ ...input, wcRefundId: 78 })
  assert.equal(tasks.length, 2, 'another refund is another task')
})

test('a failure to record the warning never throws into the sync', async () => {
  const client = { wmsOperatorTask: { createMany: async () => { throw new Error('db down') } } }
  await recordRefundWithoutReturnWarehouse({ client: client as never, writeActivity: (async () => {}) as never, orderId: 'so-1', orderNumber: null, externalOrderId: 1, wcRefundId: 1, amount: '1.00' })
})

test('the new operator-task reason is listed and has a label', () => {
  assert.ok((WMS_OPERATOR_TASK_REASONS as readonly string[]).includes('REFUND_NO_RETURN_WAREHOUSE'))
  assert.match(WMS_OPERATOR_TASK_REASON_LABELS.REFUND_NO_RETURN_WAREHOUSE, /no default return warehouse/i)
})
