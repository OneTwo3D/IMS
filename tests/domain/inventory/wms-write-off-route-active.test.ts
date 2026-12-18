import assert from 'node:assert/strict'
import test from 'node:test'
import { writeOffRoutesByWarehouseCode, type WriteOffRouteBinding } from '../../../lib/domain/inventory/wms-write-off-route'

const binding = (active: boolean): WriteOffRouteBinding & { warehouse: { code: string }; returnsWarehouse: { code: string } | null } => ({
  connector: 'mintsoft',
  active,
  stockSyncMode: 'NOTIFICATION_ONLY',
  alignmentConfirmedAt: null,
  discrepancyThresholds: null,
  alignDownReason: null,
  connection: { active: true },
  warehouse: { code: 'MIL1' },
  returnsWarehouse: { code: 'RXT2' },
})

/** A settings client with nothing stored: every cron reads its registry default and the cost-required rule reads off. */
const settingsClient = { setting: { findUnique: async () => null, findMany: async () => [] } } as never

test('the write-off advice route lists a returns warehouse only for an ACTIVE binding', async () => {
  const active = await writeOffRoutesByWarehouseCode(settingsClient, [binding(true)], ['mintsoft'])
  assert.deepEqual(Object.keys(active).sort(), ['MIL1', 'RXT2'])
  assert.equal(active.RXT2?.mode, 'IMS_MASTER', 'a returns-only warehouse is written off in IMS')
  assert.notEqual(active.MIL1?.mode, 'UNKNOWN', 'the settings read succeeded, so the main warehouse reads its binding route')
  const inactive = await writeOffRoutesByWarehouseCode(settingsClient, [binding(false)], ['mintsoft'])
  assert.deepEqual(Object.keys(inactive), ['MIL1'], 'a deactivated binding keeps its returns warehouse but does not redirect returns to it')
})

test('a warehouse that is an active binding main and an inactive binding returns warehouse keeps its main-warehouse route', async () => {
  const activeMain = binding(true)
  const inactiveOther = { ...binding(false), warehouse: { code: 'OTH1' }, returnsWarehouse: { code: 'MIL1' } }
  const routes = await writeOffRoutesByWarehouseCode(settingsClient, [activeMain, inactiveOther], ['mintsoft'])
  assert.deepEqual(Object.keys(routes).sort(), ['MIL1', 'OTH1', 'RXT2'])
  const alone = await writeOffRoutesByWarehouseCode(settingsClient, [activeMain], ['mintsoft'])
  assert.deepEqual(routes.MIL1, alone.MIL1, 'MIL1 keeps the route of its own active binding: the inactive binding does not make it a returns-only warehouse')
  assert.equal(routes.RXT2?.mode, 'IMS_MASTER')
})

test('a failing settings read leaves every listed code UNKNOWN', async () => {
  const broken = { setting: { findUnique: async () => { throw new Error('db down') }, findMany: async () => { throw new Error('db down') } } } as never
  const routes = await writeOffRoutesByWarehouseCode(broken, [binding(true)], ['mintsoft'])
  assert.deepEqual(routes, { MIL1: { mode: 'UNKNOWN' }, RXT2: { mode: 'UNKNOWN' } })
})
