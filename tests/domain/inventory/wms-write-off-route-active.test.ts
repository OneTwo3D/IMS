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

test('the write-off advice route lists a returns warehouse only for an ACTIVE binding', async () => {
  // No settings client: the context read fails and every listed code reads UNKNOWN; which codes are listed is what is checked here.
  const client = {} as never
  const active = await writeOffRoutesByWarehouseCode(client, [binding(true)], ['mintsoft'])
  assert.deepEqual(Object.keys(active).sort(), ['MIL1', 'RXT2'])
  const inactive = await writeOffRoutesByWarehouseCode(client, [binding(false)], ['mintsoft'])
  assert.deepEqual(Object.keys(inactive), ['MIL1'], 'a deactivated binding keeps its returns warehouse but does not redirect returns to it')
})
