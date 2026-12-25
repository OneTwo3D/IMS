import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A MINTSOFT BINDING'S RETURNS WAREHOUSE, AGAINST A REAL POSTGRES.
 *  - the column is nullable (null = the binding's own warehouse) and deleting the warehouse sets it back to null;
 *  - validateWmsReturnsWarehouse refuses an inactive warehouse (unless unchanged), another ACTIVE binding's main warehouse, and a quarantine
 *    warehouse while the return condition check is on; it accepts a free warehouse and the binding's own warehouse.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

async function world() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  const mod = await import('../../lib/domain/inventory/wms-returns-warehouse.ts')
  return { db, mod }
}

test('returns warehouse validation and the SetNull relation', { skip }, async () => {
  const { db, mod } = await world()
  const tag = randomUUID().slice(0, 8).toUpperCase()
  const wh = async (suffix: string, extra: Record<string, unknown> = {}) =>
    db.warehouse.create({ data: { code: `MRW-${suffix}-${tag}`, name: suffix, type: 'STANDARD', ...extra } })
  const [mil, ear, rxt, off, quar, sale, synced] = await Promise.all([
    wh('MIL'), wh('EAR', { availableForSale: false }), wh('RXT', { availableForSale: false }), wh('OFF', { availableForSale: false, active: false }),
    wh('QAR', { type: 'QUARANTINE', availableForSale: false, availableForPurchaseOrders: false }), wh('SALE'), wh('SYNC', { availableForSale: false, syncToStore: true }),
  ])
  const conn = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `mrw-${tag}` } })
  const connectionId = conn.id
  const milBinding = await db.externalWmsBinding.create({ data: { connectionId, warehouseId: mil.id, connector: 'mintsoft', externalWarehouseId: `x-${tag}-1` } })
  const earBinding = await db.externalWmsBinding.create({ data: { connectionId, warehouseId: ear.id, connector: 'mintsoft', externalWarehouseId: `x-${tag}-2` } })
  const settingKey = 'return_condition_check_enabled'
  const priorSetting = await db.setting.findUnique({ where: { key: settingKey } })
  try {
    assert.equal(milBinding.returnsWarehouseId, null)
    const check = (id: string, extra: { bindingId?: string | null; unchanged?: boolean } = {}) =>
      mod.validateWmsReturnsWarehouse(db, { returnsWarehouseId: id, bindingId: extra.bindingId ?? milBinding.id, unchanged: extra.unchanged ?? false })
    assert.equal(await check(rxt.id), null)
    assert.equal(await check(mil.id), null, "the binding's own warehouse is allowed")
    assert.match((await check(ear.id)) ?? '', /another warehouse binding/)
    assert.match((await check(off.id)) ?? '', /must be an active warehouse/)
    assert.equal(await check(off.id, { unchanged: true }), null, 'an unchanged value may stay after the warehouse is deactivated')
    assert.equal(await check(quar.id), null, 'quarantine is only refused with the condition check on')
    assert.match((await check(sale.id)) ?? '', /available for sale or synced to the store/)
    assert.match((await check(synced.id)) ?? '', /available for sale or synced to the store/)
    assert.equal(await check(sale.id, { unchanged: true }), null, 'an unchanged value may stay')
    assert.equal(await check(mil.id), null, 'the own warehouse may be for sale')
    // The reverse: a warehouse that is another binding's returns warehouse cannot be a binding's main warehouse.
    await db.externalWmsBinding.update({ where: { id: milBinding.id }, data: { returnsWarehouseId: rxt.id } })
    assert.equal(await mod.isAnotherBindingsReturnsWarehouse(db, rxt.id, earBinding.id), true)
    assert.equal(await mod.isAnotherBindingsReturnsWarehouse(db, rxt.id, milBinding.id), false)
    assert.equal(await mod.isAnotherBindingsReturnsWarehouse(db, ear.id, null), false)
    // M1: only the binding's MAIN warehouse reads its route; a returns-only warehouse is the IMS route.
    const routeMod = await import('../../lib/domain/inventory/wms-write-off-route.ts')
    assert.deepEqual(await routeMod.loadWmsWriteOffRoute(db, [rxt.id]), { mode: 'IMS_MASTER' })
    const byCode = await routeMod.writeOffRoutesByWarehouseCode(db, [{ connector: 'mintsoft', active: true, stockSyncMode: 'NOTIFICATION_ONLY', alignmentConfirmedAt: null, discrepancyThresholds: null, alignDownReason: null, connection: { active: true }, warehouse: { code: mil.code }, returnsWarehouse: { code: rxt.code } }], ['mintsoft'])
    assert.equal(byCode[rxt.code]?.mode, 'IMS_MASTER')
    assert.equal(byCode[mil.code]?.mode, 'IMS_MASTER')
    // A deactivated binding keeps its returns warehouse but no longer redirects returns to it: the server route reads it as unbound.
    await db.externalWmsBinding.update({ where: { id: milBinding.id }, data: { active: false } })
    assert.deepEqual(await routeMod.loadWmsWriteOffRoute(db, [rxt.id]), { mode: 'UNKNOWN' }, 'inactive binding: not a returns-only warehouse')
    await db.externalWmsBinding.update({ where: { id: milBinding.id }, data: { active: true } })
    await db.externalWmsBinding.update({ where: { id: milBinding.id }, data: { returnsWarehouseId: null } })

    await db.setting.upsert({ where: { key: settingKey }, create: { key: settingKey, value: 'true' }, update: { value: 'true' } })
    assert.match((await check(quar.id)) ?? '', /quarantine warehouse cannot receive warehouse-system returns/)
    assert.equal(await check(rxt.id), null)

    await db.externalWmsBinding.update({ where: { id: earBinding.id }, data: { active: false } })
    assert.equal(await check(ear.id), null, 'an inactive binding no longer blocks its warehouse')

    await db.externalWmsBinding.update({ where: { id: milBinding.id }, data: { returnsWarehouseId: rxt.id } })
    await db.externalWmsBinding.update({ where: { id: milBinding.id }, data: { returnsWarehouseId: null } })
    await db.externalWmsBinding.update({ where: { id: milBinding.id }, data: { returnsWarehouseId: rxt.id } })
    await db.warehouse.delete({ where: { id: rxt.id } })
    assert.equal((await db.externalWmsBinding.findUniqueOrThrow({ where: { id: milBinding.id } })).returnsWarehouseId, null)
  } finally {
    if (priorSetting) await db.setting.update({ where: { key: settingKey }, data: { value: priorSetting.value } })
    else await db.setting.deleteMany({ where: { key: settingKey } })
    await db.externalWmsBinding.deleteMany({ where: { id: { in: [milBinding.id, earBinding.id] } } })
    await db.wmsConnection.delete({ where: { id: conn.id } })
    await db.warehouse.deleteMany({ where: { id: { in: [mil.id, ear.id, rxt.id, off.id, quar.id, sale.id, synced.id] } } })
  }
})

test('only ACTIVE bindings count in the reverse check, and the quarantine census', { skip }, async () => {
  const { db, mod } = await world()
  const quarantineMod = await import('../../lib/domain/inventory/quarantine-warehouse.ts')
  const tag = randomUUID().slice(0, 8).toUpperCase()
  const [mil, rxt] = await Promise.all([
    db.warehouse.create({ data: { code: `MRA-MIL-${tag}`, name: 'MIL', type: 'STANDARD' } }),
    db.warehouse.create({ data: { code: `MRA-RXT-${tag}`, name: 'RXT', type: 'STANDARD', availableForSale: false } }),
  ])
  const conn = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `mra-${tag}` } })
  const binding = await db.externalWmsBinding.create({ data: { connectionId: conn.id, warehouseId: mil.id, connector: 'mintsoft', externalWarehouseId: `x-${tag}`, returnsWarehouseId: rxt.id } })
  try {
    assert.equal(await mod.isAnotherBindingsReturnsWarehouse(db, rxt.id, null), true)
    assert.equal((await quarantineMod.loadQuarantineBlockers(db, rxt.id)).wmsBindings, 1)
    await db.externalWmsBinding.update({ where: { id: binding.id }, data: { active: false } })
    assert.equal(await mod.isAnotherBindingsReturnsWarehouse(db, rxt.id, null), false, 'an inactive binding no longer holds its returns warehouse')
    assert.equal((await quarantineMod.loadQuarantineBlockers(db, rxt.id)).wmsBindings, 0)
    assert.deepEqual([...(await quarantineMod.returnsOnlyWarehouseIds(db, [rxt.id, mil.id]))], [], 'inactive: not returns-only')
    await db.externalWmsBinding.update({ where: { id: binding.id }, data: { active: true } })
    assert.deepEqual([...(await quarantineMod.returnsOnlyWarehouseIds(db, [rxt.id, mil.id]))], [rxt.id])
  } finally {
    await db.externalWmsBinding.delete({ where: { id: binding.id } })
    await db.wmsConnection.delete({ where: { id: conn.id } })
    await db.warehouse.deleteMany({ where: { id: { in: [mil.id, rxt.id] } } })
  }
})
