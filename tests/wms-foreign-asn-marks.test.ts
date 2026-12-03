import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * AN OPERATOR MARKS A REMOTE ASN AS WAREHOUSE-MADE (not ours): the domain writer (refusals, uniqueness, audit in the same transaction) and the
 * Mintsoft server actions (the permission each takes, and that nothing is written when it is missing).
 */

type Mark = { id: string; connector: string; sourceType: string; sourceId: string; reference: string; externalAsnId: string; reason: string; markedById: string | null }
const marks: Mark[] = []
const audits: Array<Record<string, unknown>> = []
const mappedIds = new Set<string>()
const unresolvedCreates = new Set<string>() // `${connector}|${sourceId}` with an unresolved push attempt
const locks: string[] = []
const permissionsAsked: string[] = []
let deniedPermission: string | null = null

const fakeDb = {
  wmsForeignAsnMark: {
    findMany: async ({ where }: { where: Partial<Mark> }) => marks.filter((m) => Object.entries(where).every(([k, v]) => (m as Record<string, unknown>)[k] === v)),
    findFirst: async ({ where }: { where: Partial<Mark> }) => marks.find((m) => Object.entries(where).every(([k, v]) => (m as Record<string, unknown>)[k] === v)) ?? null,
    create: async ({ data }: { data: Omit<Mark, 'id'> }) => { marks.push({ id: `m${marks.length + 1}`, ...data }); return data },
    delete: async ({ where }: { where: { id: string } }) => { marks.splice(marks.findIndex((m) => m.id === where.id), 1) },
  },
  wmsAsnMap: {
    findFirst: async ({ where }: { where: { connector: string; externalAsnId: string } }) => (mappedIds.has(`${where.connector}|${where.externalAsnId}`) ? { id: 'map-1' } : null),
  },
  wmsAsnPushAttempt: {
    findFirst: async ({ where }: { where: { connector: string; sourceId: string; resolvedAt: null } }) => (unresolvedCreates.has(`${where.connector}|${where.sourceId}`) ? { id: 'att-1' } : null),
  },
  $queryRaw: async (strings: TemplateStringsArray) => { locks.push(strings.join('?')); return [] },
  purchaseOrder: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === 'po-1' ? { reference: 'PO-1' } : null) },
  stockTransfer: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === 'tr-1' ? { reference: 'TRF-1' } : null) },
  activityLog: { create: async ({ data }: { data: Record<string, unknown> }) => { audits.push(data) } },
  $transaction: async (fn: (tx: object) => unknown) => fn(fakeDb),
}
mock.module('@/lib/db', { namedExports: { db: fakeDb } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => {
      permissionsAsked.push(permission)
      if (deniedPermission === permission) throw new Error(`Forbidden: missing permission ${permission}`)
      return { user: { id: 'op-1', role: 'ADMIN' } }
    },
    requireFreshPermission: async () => ({ user: { id: 'op-1' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true, logActivityInTransaction: async (client: typeof fakeDb, params: Record<string, unknown>) => { await client.activityLog.create({ data: params }) } } })
mock.module('@/lib/integration-plugins', { namedExports: { getIntegrationPluginState: async () => ({ mintsoft: true }), isIntegrationPluginEnabled: async () => true, INTEGRATION_PLUGIN_SETTING_KEYS: {} } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

function reset() {
  marks.length = 0
  audits.length = 0
  mappedIds.clear()
  unresolvedCreates.clear()
  locks.length = 0
  permissionsAsked.length = 0
  deniedPermission = null
}

test('records the mark with who, when-by-row and reason, and writes the audit entry', async () => {
  reset()
  const { markForeignAsn } = await import('../lib/domain/wms/foreign-asn-marks.ts')
  const result = await markForeignAsn(fakeDb as never, { connector: 'x', sourceType: 'PURCHASE_ORDER', sourceId: 'po-1', externalAsnId: ' 6117 ', reason: ' made by the warehouse on arrival ', userId: 'op-1' })
  assert.equal(result.success, true)
  assert.deepEqual(marks.map((m) => [m.externalAsnId, m.reference, m.reason, m.markedById]), [['6117', 'PO-1', 'made by the warehouse on arrival', 'op-1']])
  assert.equal(audits.length, 1)
  assert.equal(audits[0]!.action, 'wms_asn_marked_foreign')
  assert.equal(audits[0]!.entityType, 'PURCHASE_ORDER')
  assert.equal(audits[0]!.userId, 'op-1')
})

test('refuses an ASN id IMS created or tracks (in the map, for any source): nothing written, nothing audited', async () => {
  reset()
  mappedIds.add('x|6117')
  const { markForeignAsn } = await import('../lib/domain/wms/foreign-asn-marks.ts')
  const result = await markForeignAsn(fakeDb as never, { connector: 'x', sourceType: 'PURCHASE_ORDER', sourceId: 'po-1', externalAsnId: '6117', reason: 'warehouse made it', userId: 'op-1' })
  assert.equal(result.success, false)
  assert.match((result as { error: string }).error, /created or already tracks/)
  assert.equal(marks.length, 0)
  assert.equal(audits.length, 0)
})

test('refuses a missing or too-short reason, an unknown order, a reservation placeholder id, and a duplicate mark', async () => {
  reset()
  const { markForeignAsn } = await import('../lib/domain/wms/foreign-asn-marks.ts')
  const base = { connector: 'x', sourceType: 'PURCHASE_ORDER' as const, sourceId: 'po-1', externalAsnId: '6117', userId: 'op-1' }
  for (const reason of [undefined, '', '  ', 'ab', 'x'.repeat(501)]) {
    assert.equal((await markForeignAsn(fakeDb as never, { ...base, reason })).success, false, `reason ${String(reason).slice(0, 5)} refused`)
  }
  assert.equal((await markForeignAsn(fakeDb as never, { ...base, sourceId: 'nope', reason: 'valid reason' })).success, false)
  assert.equal((await markForeignAsn(fakeDb as never, { ...base, reason: 'valid reason' })).success, true)
  const again = await markForeignAsn(fakeDb as never, { ...base, reason: 'valid reason' })
  assert.equal(again.success, false)
  assert.match((again as { error: string }).error, /already marked/)
  assert.equal(marks.length, 1)
})

test('an id mapped under ANOTHER connector is not ours for this one (connector scoping)', async () => {
  reset()
  mappedIds.add('other|6117')
  const { markForeignAsn } = await import('../lib/domain/wms/foreign-asn-marks.ts')
  const result = await markForeignAsn(fakeDb as never, { connector: 'x', sourceType: 'PURCHASE_ORDER', sourceId: 'po-1', externalAsnId: '6117', reason: 'valid reason', userId: 'op-1' })
  assert.equal(result.success, true)
})

test('takes the parent order lock before reading the map (purchase order, then transfer)', async () => {
  reset()
  const { markForeignAsn } = await import('../lib/domain/wms/foreign-asn-marks.ts')
  await markForeignAsn(fakeDb as never, { connector: 'x', sourceType: 'PURCHASE_ORDER', sourceId: 'po-1', externalAsnId: '1', reason: 'valid reason', userId: 'op-1' })
  await markForeignAsn(fakeDb as never, { connector: 'x', sourceType: 'STOCK_TRANSFER', sourceId: 'tr-1', externalAsnId: '2', reason: 'valid reason', userId: 'op-1' })
  assert.equal(locks.length, 2)
  assert.match(locks[0]!, /purchase_orders .* FOR UPDATE/)
  assert.match(locks[1]!, /stock_transfers .* FOR UPDATE/)
})

test('refuses while an attempted, unresolved own create exists for this source (it may have landed as that ASN); another source is unaffected', async () => {
  reset()
  unresolvedCreates.add('x|po-1')
  const { markForeignAsn } = await import('../lib/domain/wms/foreign-asn-marks.ts')
  const result = await markForeignAsn(fakeDb as never, { connector: 'x', sourceType: 'PURCHASE_ORDER', sourceId: 'po-1', externalAsnId: '6117', reason: 'valid reason', userId: 'op-1' })
  assert.equal(result.success, false)
  assert.match((result as { error: string }).error, /create for this order and does not know the result/)
  assert.equal(marks.length, 0)
  assert.equal(audits.length, 0)
})

test('a mark is per source: the read for another source or connector does not see it', async () => {
  reset()
  const { markForeignAsn, readForeignAsnIds } = await import('../lib/domain/wms/foreign-asn-marks.ts')
  await markForeignAsn(fakeDb as never, { connector: 'x', sourceType: 'PURCHASE_ORDER', sourceId: 'po-1', externalAsnId: '6117', reason: 'valid reason', userId: 'op-1' })
  assert.deepEqual([...await readForeignAsnIds(fakeDb as never, 'x', 'PURCHASE_ORDER', 'po-1')], ['6117'])
  assert.deepEqual([...await readForeignAsnIds(fakeDb as never, 'x', 'PURCHASE_ORDER', 'po-2')], [])
  assert.deepEqual([...await readForeignAsnIds(fakeDb as never, 'x', 'STOCK_TRANSFER', 'po-1')], [])
  assert.deepEqual([...await readForeignAsnIds(fakeDb as never, 'y', 'PURCHASE_ORDER', 'po-1')], [])
})

test('undo removes the mark and audits it; undoing an unmarked ASN is refused', async () => {
  reset()
  const { markForeignAsn, unmarkForeignAsn } = await import('../lib/domain/wms/foreign-asn-marks.ts')
  const id = { connector: 'x', sourceType: 'PURCHASE_ORDER' as const, sourceId: 'po-1', externalAsnId: '6117', userId: 'op-1' }
  assert.equal((await unmarkForeignAsn(fakeDb as never, id)).success, false)
  await markForeignAsn(fakeDb as never, { ...id, reason: 'valid reason' })
  const result = await unmarkForeignAsn(fakeDb as never, id)
  assert.equal(result.success, true)
  assert.equal(marks.length, 0)
  assert.deepEqual(audits.map((a) => a.action), ['wms_asn_marked_foreign', 'wms_asn_foreign_mark_removed'])
})

for (const [label, markName, unmarkName, permission, sourceId, entity] of [
  ['purchase order', 'markMintsoftPurchaseOrderAsnForeign', 'unmarkMintsoftPurchaseOrderAsnForeign', 'purchasing.receive', 'po-1', 'PURCHASE_ORDER'],
  ['transfer', 'markMintsoftTransferAsnForeign', 'unmarkMintsoftTransferAsnForeign', 'stock_control.transfer', 'tr-1', 'STOCK_TRANSFER'],
] as const) {
  test(`${label} actions: gated on ${permission}, mark then undo, both audited`, async () => {
    reset()
    const actions = await import('../app/actions/mintsoft-sync.ts')
    const marked = await actions[markName](sourceId, '6117', 'the warehouse made this one')
    assert.equal(marked.success, true, JSON.stringify(marked))
    assert.equal(permissionsAsked.at(-1), permission)
    assert.equal(audits.at(-1)!.entityType, entity)
    const undone = await actions[unmarkName](sourceId, '6117')
    assert.equal(undone.success, true, JSON.stringify(undone))
    assert.equal(permissionsAsked.at(-1), permission)
    assert.equal(marks.length, 0)
    assert.equal(audits.length, 2)
  })

  test(`${label} actions: without ${permission} nothing is written or audited`, async () => {
    reset()
    deniedPermission = permission
    const actions = await import('../app/actions/mintsoft-sync.ts')
    await assert.rejects(() => actions[markName](sourceId, '6117', 'the warehouse made this one'), /missing permission/)
    await assert.rejects(() => actions[unmarkName](sourceId, '6117'), /missing permission/)
    assert.equal(marks.length, 0)
    assert.equal(audits.length, 0)
  })

  test(`${label} action: our own (mapped) ASN is refused through the action`, async () => {
    reset()
    mappedIds.add('mintsoft|6117')
    const actions = await import('../app/actions/mintsoft-sync.ts')
    const result = await actions[markName](sourceId, '6117', 'the warehouse made this one')
    assert.equal(result.success, false)
    assert.equal(marks.length, 0)
    assert.equal(audits.length, 0)
  })
}

test('the creators write the durable push record before createAsn, and resolve it on success and on a proven-absent lookup (source pin)', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../app/actions/mintsoft-sync.ts', import.meta.url), 'utf8')
  for (const type of ['PURCHASE_ORDER', 'STOCK_TRANSFER']) {
    const record = source.indexOf(`recordMintsoftAsnPushAttempt('${type}'`)
    assert.ok(record > 0, `${type} records the push attempt`)
    assert.ok(source.indexOf('connector.createAsn(', record) - record < 400, `${type}: the record is written immediately before the push`)
    assert.ok(source.includes(`resolveMintsoftAsnPushAttempts('${type}', String(parsedId.data), lookupStartedAt)`), `${type} resolves on a complete lookup`)
    assert.ok(source.includes(`resolveMintsoftAsnPushAttempts('${type}', String(parsedId.data))\n`), `${type} resolves when an ASN is recorded`)
  }
  assert.equal(source.includes('remoteCreateAttemptedAt: { not: null }'), false)
})
