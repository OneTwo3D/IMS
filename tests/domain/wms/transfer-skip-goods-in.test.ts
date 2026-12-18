import assert from 'node:assert/strict'
import test from 'node:test'
import {
  findSkipWmsGoodsInTransferIds,
  listSkipWmsGoodsInPairs,
  SKIP_WMS_GOODS_IN_REFUSAL,
  validateSkipWmsGoodsIn,
} from '@/lib/domain/wms/transfer-skip-goods-in'

/**
 * "Book only, no goods-in notice": which (source, destination) pairs may carry the flag. Only a binding's returns warehouse into that binding's
 * own warehouse. A fake client answers the binding lookup from a table, applying the where clause the helper sends.
 */

type Binding = { warehouseId: string; returnsWarehouseId: string | null; active: boolean; connectionActive: boolean }

function client(bindings: Binding[]) {
  return {
    externalWmsBinding: {
      findFirst: async ({ where }: { where: { warehouseId: string; returnsWarehouseId: string; active: boolean; connection: { active: boolean } } }) => {
        const hit = bindings.find((b) => b.warehouseId === where.warehouseId && b.returnsWarehouseId === where.returnsWarehouseId && b.active === where.active && b.connectionActive === where.connection.active)
        return hit ? { id: 'b1' } : null
      },
      findMany: async () => bindings.filter((b) => b.active && b.connectionActive && b.returnsWarehouseId !== null).map((b) => ({ warehouseId: b.warehouseId, returnsWarehouseId: b.returnsWarehouseId })),
    },
  } as never
}

const MIL1_BINDING: Binding = { warehouseId: 'MIL1', returnsWarehouseId: 'RXT2', active: true, connectionActive: true }

test('RXT2 -> MIL1 (the binding returns warehouse into the binding warehouse) qualifies', async () => {
  assert.equal(await validateSkipWmsGoodsIn(client([MIL1_BINDING]), { fromWarehouseId: 'RXT2', toWarehouseId: 'MIL1' }), null)
})

test('the reverse direction, an unrelated source, an unbound destination and the same warehouse are refused', async () => {
  const c = client([MIL1_BINDING])
  assert.equal(await validateSkipWmsGoodsIn(c, { fromWarehouseId: 'MIL1', toWarehouseId: 'RXT2' }), SKIP_WMS_GOODS_IN_REFUSAL)
  assert.equal(await validateSkipWmsGoodsIn(c, { fromWarehouseId: 'MAIN', toWarehouseId: 'MIL1' }), SKIP_WMS_GOODS_IN_REFUSAL)
  assert.equal(await validateSkipWmsGoodsIn(c, { fromWarehouseId: 'RXT2', toWarehouseId: 'MAIN' }), SKIP_WMS_GOODS_IN_REFUSAL)
  assert.equal(await validateSkipWmsGoodsIn(c, { fromWarehouseId: 'MIL1', toWarehouseId: 'MIL1' }), SKIP_WMS_GOODS_IN_REFUSAL)
})

test('an inactive binding or inactive connection does not qualify; a binding with no returns warehouse never does', async () => {
  assert.equal(await validateSkipWmsGoodsIn(client([{ ...MIL1_BINDING, active: false }]), { fromWarehouseId: 'RXT2', toWarehouseId: 'MIL1' }), SKIP_WMS_GOODS_IN_REFUSAL)
  assert.equal(await validateSkipWmsGoodsIn(client([{ ...MIL1_BINDING, connectionActive: false }]), { fromWarehouseId: 'RXT2', toWarehouseId: 'MIL1' }), SKIP_WMS_GOODS_IN_REFUSAL)
  assert.deepEqual(await listSkipWmsGoodsInPairs(client([{ ...MIL1_BINDING, returnsWarehouseId: null }])), [])
})

test('the pair list names RXT2 -> MIL1 once and skips a binding whose returns warehouse is its own', async () => {
  const pairs = await listSkipWmsGoodsInPairs(client([MIL1_BINDING, { ...MIL1_BINDING, warehouseId: 'X', returnsWarehouseId: 'X' }]))
  assert.deepEqual(pairs, [{ fromWarehouseId: 'RXT2', toWarehouseId: 'MIL1' }])
})

test('findSkipWmsGoodsInTransferIds asks only for flagged rows and returns their ids', async () => {
  let seenWhere: unknown
  const ids = await findSkipWmsGoodsInTransferIds({
    stockTransfer: { findMany: async ({ where }: { where: unknown }) => { seenWhere = where; return [{ id: 't2' }] } },
  } as never, ['t1', 't2'])
  assert.deepEqual([...ids], ['t2'])
  assert.deepEqual(seenWhere, { id: { in: ['t1', 't2'] }, skipWmsGoodsIn: true })
  assert.equal((await findSkipWmsGoodsInTransferIds({} as never, [])).size, 0)
})
