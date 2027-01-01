import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

mock.module('@/lib/db', { namedExports: { db: {} } })

test('a variation under an archived parent names the parent first', async () => {
  const { notShownBecause, notShownReasons } = await import('@/lib/domain/product-master/copy/publish')
  const shown = { shopHidden: false, hiddenByPerson: false }
  // The variation shows ARCHIVED because its parent does; its own status may be Active.
  const variation = { ...shown, lifecycleStatus: 'ARCHIVED', parent: { ...shown, lifecycleStatus: 'ARCHIVED' } }
  assert.equal(notShownBecause(variation), 'its parent is archived in the IMS')
  assert.deepEqual(notShownReasons(variation).map((reason) => reason.code), ['parent_not_shown', 'archived'])
  assert.equal(notShownBecause({ ...variation, parent: { ...shown, lifecycleStatus: 'ACTIVE' } }), 'it is archived in the IMS')
})

test('a Component, and a variation under a Component parent, are not shown and say why', async () => {
  const { notShownBecause, notShownReasons } = await import('@/lib/domain/product-master/copy/publish')
  const shown = { shopHidden: false, hiddenByPerson: false }
  const component = { ...shown, lifecycleStatus: 'COMPONENT', parent: null }
  assert.equal(notShownBecause(component), 'it is a Component in the IMS, a part that is never sold on its own')
  assert.deepEqual(notShownReasons(component).map((reason) => reason.code), ['component'])
  // The variation shows COMPONENT because its parent does; its own status may be Active.
  const variation = { ...component, parent: { ...shown, lifecycleStatus: 'COMPONENT' } }
  assert.equal(notShownBecause(variation), 'its parent is a Component in the IMS')
  assert.deepEqual(notShownReasons(variation).map((reason) => reason.code), ['parent_not_shown', 'component'])
})
