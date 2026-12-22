import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'
import { NextResponse } from 'next/server'

const root = mkdtempSync(path.join(os.tmpdir(), 'scanner-app-'))
process.env.UPLOAD_STORAGE_DIR = root
const folder = path.join(root, 'scanner-app')

type Session = { user: { id: string; role: string } } | NextResponse
let session: Session

mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => session } })

let lib: typeof import('../../lib/mobile/app-download.ts')
let route: typeof import('../../app/api/scanner-app/route.ts')
test.before(async () => {
  lib = await import('../../lib/mobile/app-download.ts')
  route = await import('../../app/api/scanner-app/route.ts')
})

const as = (role: string): Session => ({ user: { id: `${role}-user`, role } })
// Node prints its own warnings through console.error too, so count only this module's lines.
const ownLines = (calls: { arguments: unknown[] }[]) => calls.filter((call) => String(call.arguments[0]).startsWith('[scanner-app]')).length
const put = (name: string, body = name) => writeFileSync(path.join(folder, name), body)

test.beforeEach(() => {
  rmSync(folder, { recursive: true, force: true })
  session = as('ADMIN')
})
test.after(() => rmSync(root, { recursive: true, force: true }))

test('a missing or empty folder offers nothing and logs nothing', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined)
  assert.equal(await lib.findLatestScannerApp(), null)
  mkdirSync(folder)
  assert.equal(await lib.findLatestScannerApp(), null)
  assert.equal(ownLines(logged.mock.calls), 0)
})

test('any other read error answers null and is logged', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined)
  writeFileSync(folder, 'not a folder')
  assert.equal(await lib.findLatestScannerApp(), null)
  assert.equal(ownLines(logged.mock.calls), 1)
})

test('the highest version wins by number, not by name order or write order', async () => {
  mkdirSync(folder)
  put('ims-scanner-0.10.0-release.apk', 'ten')
  put('ims-scanner-0.9.0-release.apk')
  put('ims-scanner-0.2.11-release.apk')
  assert.deepEqual(await lib.findLatestScannerApp(), {
    version: '0.10.0',
    filename: 'ims-scanner-0.10.0-release.apk',
    path: path.join(folder, 'ims-scanner-0.10.0-release.apk'),
    size: 3,
  })
  put('ims-scanner-1.0.0-release.apk')
  assert.equal((await lib.findLatestScannerApp())?.version, '1.0.0')
})

test('other names, directories and symlinks are ignored', async () => {
  mkdirSync(folder)
  put('ims-scanner-9.0.0-debug.apk')
  put('ims-scanner-9.0.0-release.apk.part')
  put('ims-scanner-9.0-release.apk')
  put('ims-scanner-09.0.0-release.apk')
  put('IMS-scanner-9.0.0-release.apk')
  put('old-ims-scanner-9.0.0-release.apk')
  mkdirSync(path.join(folder, 'ims-scanner-9.1.0-release.apk'))
  const outside = path.join(root, 'outside.apk')
  writeFileSync(outside, 'secret')
  symlinkSync(outside, path.join(folder, 'ims-scanner-9.2.0-release.apk'))
  assert.equal(await lib.findLatestScannerApp(), null)
  put('ims-scanner-0.1.0-release.apk')
  assert.equal((await lib.findLatestScannerApp())?.version, '0.1.0')
})

test('the route refuses without a session (401) or without settings.users (403), even when a file is there', async () => {
  mkdirSync(folder)
  put('ims-scanner-1.0.0-release.apk')
  session = NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  assert.equal((await route.GET()).status, 401)
  for (const role of ['MANAGER', 'WAREHOUSE', 'FINANCE', 'READONLY', 'SUPPLIER']) {
    session = as(role)
    const response = await route.GET()
    assert.equal(response.status, 403, role)
    assert.equal(response.headers.get('content-disposition'), null, role)
  }
})

test('the route answers 404 when nothing is published', async () => {
  assert.equal((await route.GET()).status, 404)
})

test('the route serves the newest build as a download that is not cached', async () => {
  mkdirSync(folder)
  put('ims-scanner-1.0.0-release.apk', 'old')
  put('ims-scanner-1.2.0-release.apk', 'newest build')
  const response = await route.GET()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/vnd.android.package-archive')
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="ims-scanner-1.2.0-release.apk"')
  assert.equal(response.headers.get('content-length'), '12')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(await response.text(), 'newest build')
})
