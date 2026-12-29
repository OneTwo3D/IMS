import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'

/** WHO MAY UPLOAD AND SEE A PRODUCT PICTURE: the two routes of the media store and the reorder action, with the session, the switch and the store replaced. */
const state = {
  on: true,
  role: null as string | null,
  media: 'ims',
  stored: [] as { productId: string; kind: string; bytes: number; userId: string | null; expectMaster?: string }[],
  reordered: [] as unknown[],
  answer: { ok: true, mediaId: 'm1', deduplicated: false } as Record<string, unknown>,
  row: null as null | { id: string; kind: string; mime: string; storageKey: string },
}

class Denied extends Error {}
mock.module('@/lib/auth/server', {
  namedExports: {
    requireApiAuth: async () => (state.role ? { user: { id: 'u1', role: state.role } } : Response.json({ error: 'Unauthorized' }, { status: 401 })),
    requirePermission: async (permission: string) => {
      const { hasPermission } = await import('@/lib/permissions')
      if (!state.role || !hasPermission(state.role as never, permission as never)) throw new Denied(permission)
      return { user: { id: 'u1', role: state.role } }
    },
  },
})
mock.module('@/lib/domain/product-master/settings', {
  namedExports: {
    isProductEditorEnabled: async () => state.on,
    getProductMasterMap: async () => ({ media: state.media }),
  },
})
mock.module('@/lib/domain/product-master/media/store', {
  namedExports: {
    MAX_IMAGE_BYTES: 20 * 1024 * 1024,
    MAX_DOWNLOAD_BYTES: 50 * 1024 * 1024,
    storeMedia: async (args: { productId: string; kind: string; bytes: Buffer; userId: string | null }, _source: unknown, options?: { expectMaster?: string }) => {
      state.stored.push({ productId: args.productId, kind: args.kind, bytes: args.bytes.length, userId: args.userId, expectMaster: options?.expectMaster })
      return state.answer
    },
    reorderMedia: async (...args: unknown[]) => { state.reordered = args; return { ok: true, value: undefined } },
    findProductMedia: async () => state.row,
  },
})

const upload = async (files: number, fields: Record<string, string> = { productId: 'p1', kind: 'image' }, size = 10, headers: Record<string, string> = {}) => {
  const { POST } = await import('@/app/api/product-media/route')
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.set(key, value)
  for (let i = 0; i < files; i += 1) form.append('file', new File([new Uint8Array(size)], 'a.png', { type: 'image/png' }))
  const built = new Request('http://ims.test/api/product-media', { method: 'POST', body: form })
  const body = new Uint8Array(await built.arrayBuffer())
  return POST(new Request('http://ims.test/api/product-media', { method: 'POST', headers: { 'content-type': built.headers.get('content-type')!, ...headers }, body }))
}

test('upload: not found while the switch is off, a session and inventory.edit, and only where the IMS masters pictures', async () => {
  const check = async (status: number, label: string) => {
    state.stored.length = 0
    const response = await upload(1)
    assert.equal(response.status, status, label)
    assert.equal(state.stored.length, status === 200 ? 1 : 0, label)
  }
  Object.assign(state, { on: false, role: 'ADMIN', media: 'ims' })
  await check(404, 'switch off')
  state.on = true
  state.role = null
  await check(401, 'no session')
  for (const role of ['FINANCE', 'SUPPLIER', 'READONLY', 'WAREHOUSE']) {
    const { hasPermission } = await import('@/lib/permissions')
    if (hasPermission(role as never, 'inventory.edit')) continue
    state.role = role
    await check(403, role)
  }
  state.role = 'ADMIN'
  state.media = 'woo'
  await check(409, 'woo masters pictures')
  state.media = 'ims'
  await check(200, 'allowed')
  assert.deepEqual(state.stored, [{ productId: 'p1', kind: 'image', bytes: 10, userId: 'u1', expectMaster: 'ims' }])
})

test('upload: one file for one product, a body within what the web layer passes on, and the refusals of the store as statuses', async () => {
  Object.assign(state, { on: true, role: 'ADMIN', media: 'ims', answer: { ok: true, mediaId: 'm1', deduplicated: false } })
  state.stored.length = 0
  assert.equal((await upload(0)).status, 400)
  assert.equal((await upload(2)).status, 400)
  assert.equal((await upload(1, { kind: 'image' })).status, 400)
  assert.equal((await upload(1, { productId: 'p1', kind: 'video' })).status, 400)
  assert.equal((await upload(1, undefined, 11 * 1024 * 1024)).status, 413)
  assert.equal((await upload(1, undefined, 10, { 'content-length': String(20 * 1024 * 1024) })).status, 413)
  assert.equal(state.stored.length, 0)
  for (const [code, status] of [['too_large', 413], ['bad_type', 415], ['scan_failed', 422], ['unreadable', 422], ['not_found', 404], ['not_configured', 503], ['not_master', 409], ['busy', 503], ['storage_failed', 500], ['too_slow', 422]] as const) {
    state.answer = { ok: false, code }
    const response = await upload(1)
    assert.equal(response.status, status, code)
    const body = await response.json()
    assert.equal(body.code, code)
    // A person is told in words, not by the code.
    assert.ok(body.error.length > 20 && !body.error.includes(`(${code})`), body.error)
  }
})

test('a body cut off on the way, with no length named, is too large and not merely unreadable', async () => {
  Object.assign(state, { on: true, role: 'ADMIN', media: 'ims', answer: { ok: true, mediaId: 'm1', deduplicated: false } })
  state.stored.length = 0
  const { POST } = await import('@/app/api/product-media/route')
  const form = new FormData()
  form.set('productId', 'p1')
  form.set('kind', 'image')
  form.set('file', new File([new Uint8Array(11 * 1024 * 1024)], 'a.png'))
  const built = new Request('http://ims.test/api/product-media', { method: 'POST', body: form })
  const whole = new Uint8Array(await built.arrayBuffer())
  // Next keeps whole chunks up to its limit, so the cut falls at the limit or a little below it.
  for (const length of [10 * 1024 * 1024, 10 * 1024 * 1024 - 40_000]) {
    const response = await POST(new Request('http://ims.test/api/product-media', { method: 'POST', headers: { 'content-type': built.headers.get('content-type')! }, body: whole.slice(0, length) }))
    assert.deepEqual([response.status, (await response.json()).code], [413, 'too_large'], String(length))
  }
  assert.equal(state.stored.length, 0)
})

test('the staff preview route needs a session and serves only what the row names', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'media-route-'))
  const env = { ...process.env }
  t.after(async () => {
    process.env = env
    await rm(root, { recursive: true, force: true })
  })
  process.env.PRODUCT_MEDIA_STORAGE_DIR = root
  const key = 'p/pid/0f8fad5b-d9cb-469f-a165-70867728950e/a_01.png'
  await mkdir(path.dirname(path.join(root, key)), { recursive: true })
  await writeFile(path.join(root, key), 'original')
  await writeFile(path.join(root, key.replace('.png', '-160.webp')), 'small')
  const { GET } = await import('@/app/api/product-media/[id]/route')
  const get = (query = '') => GET(new Request(`http://ims.test/api/product-media/m1${query}`), { params: Promise.resolve({ id: 'm1' }) })
  Object.assign(state, { on: true, role: null, row: { id: 'm1', kind: 'image', mime: 'image/png', storageKey: key } })
  assert.equal((await get()).status, 401)
  state.role = 'SUPPLIER'
  assert.equal((await get()).status, 403)
  state.role = 'ADMIN'
  state.on = false
  assert.equal((await get()).status, 404)
  state.on = true
  const full = await get()
  assert.deepEqual([full.status, await full.text(), full.headers.get('content-type'), full.headers.get('x-content-type-options'), full.headers.get('cache-control')], [200, 'original', 'image/png', 'nosniff', 'private, no-store'])
  assert.equal(full.headers.get('content-disposition'), 'inline; filename="a_01.png"')
  const small = await get('?width=160&format=webp')
  assert.deepEqual([small.status, await small.text(), small.headers.get('content-type')], [200, 'small', 'image/webp'])
  for (const query of ['?width=640', '?width=999', '?width=160&format=avif', '?width=..%2F..', '?format=webp', '?format=jpeg']) assert.equal((await get(query)).status, 404, query)
  state.row = { id: 'm1', kind: 'download', mime: 'application/pdf', storageKey: key }
  assert.equal((await get()).headers.get('content-disposition'), 'attachment; filename="a_01.png"')
  state.row = { id: 'm1', kind: 'image', mime: 'image/png', storageKey: '../../etc/passwd' }
  assert.equal((await get()).status, 404)
  state.row = null
  assert.equal((await get()).status, 404)
})

test('reordering needs inventory.edit and the switch', async () => {
  const { reorderProductMedia } = await import('@/app/actions/product-media')
  Object.assign(state, { on: true, role: null })
  await assert.rejects(reorderProductMedia('p1', [], 0), Denied)
  Object.assign(state, { on: false, role: 'ADMIN' })
  const off = await reorderProductMedia('p1', [], 0)
  assert.deepEqual([off.ok, !off.ok && off.code], [false, 'not_found'])
  state.on = true
  assert.equal((await reorderProductMedia('p1', [], 0)).ok, true)
  assert.deepEqual(state.reordered, ['p1', [], 0, 'u1'])
})
