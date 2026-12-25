import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'
import { NextResponse } from 'next/server'
import { hasPermission, type Permission } from '../../lib/permissions.ts'

const root = mkdtempSync(path.join(os.tmpdir(), 'scanner-app-'))
process.env.UPLOAD_STORAGE_DIR = root
process.env.NEXTAUTH_SECRET = 'scanner-app-test-secret'
const folder = path.join(root, 'scanner-app')

type Session = { user: { id: string; role: string } } | NextResponse
let session: Session

let publicUrl: string | null
mock.module('@/lib/auth/server', {
  namedExports: {
    requireApiAuth: async () => session,
    requirePermission: async (permission: Permission) => {
      if (session instanceof NextResponse || !hasPermission(session.user.role, permission)) throw new Error('Forbidden')
      return session
    },
  },
})
mock.module('@/lib/public-app-url', { namedExports: { getPublicAppUrl: async () => publicUrl } })
let encoded: string[] = []
mock.module('qrcode', {
  defaultExport: { toDataURL: async (text: string) => { encoded.push(text); return 'data:image/png;base64,QR' } },
})

let lib: typeof import('../../lib/mobile/app-download.ts')
let route: typeof import('../../app/api/scanner-app/route.ts')
let linkRoute: typeof import('../../app/api/scanner-app/link/route.ts')
let link: typeof import('../../lib/mobile/app-download-link.ts')
let action: typeof import('../../app/actions/scanner-app.ts')
test.before(async () => {
  lib = await import('../../lib/mobile/app-download.ts')
  route = await import('../../app/api/scanner-app/route.ts')
  linkRoute = await import('../../app/api/scanner-app/link/route.ts')
  link = await import('../../lib/mobile/app-download-link.ts')
  action = await import('../../app/actions/scanner-app.ts')
})

const as = (role: string): Session => ({ user: { id: `${role}-user`, role } })
// Node prints its own warnings through console.error too, so count only this module's lines.
const ownLines = (calls: { arguments: unknown[] }[]) => calls.filter((call) => String(call.arguments[0]).startsWith('[scanner-app]')).length
const put = (name: string, body = name) => writeFileSync(path.join(folder, name), body)

test.beforeEach(() => {
  rmSync(folder, { recursive: true, force: true })
  session = as('ADMIN')
  publicUrl = 'https://ims.example.test'
  encoded = []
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

const scan = (token?: string) =>
  linkRoute.GET(new Request(`https://ims.example.test/api/scanner-app/link${token === undefined ? '' : `?token=${encodeURIComponent(token)}`}`))
const hmac = (text: string) => createHmac('sha256', 'scanner-app-test-secret').update(text).digest('hex')

test('the QR code holds a public https link that downloads the newest build without a session, more than once', async () => {
  mkdirSync(folder)
  put('ims-scanner-1.0.0-release.apk', 'old')
  put('ims-scanner-1.2.0-release.apk', 'newest build')
  const before = Date.now()
  const result = await action.createScannerAppLinkQr()
  assert.ok(result.ok)
  assert.equal(result.qrDataUrl, 'data:image/png;base64,QR')
  assert.equal(result.validForSeconds, 900)
  const lifetime = Date.parse(result.expiresAt) - before
  assert.ok(lifetime > 898_000 && lifetime <= 901_000, String(lifetime))
  assert.equal(encoded.length, 1)
  const url = new URL(encoded[0])
  assert.equal(url.origin + url.pathname, 'https://ims.example.test/api/scanner-app/link')

  session = NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await linkRoute.GET(new Request(url))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/vnd.android.package-archive')
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="ims-scanner-1.2.0-release.apk"')
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(await response.text(), 'newest build')
  }
})

test('missing, malformed, expired, tampered, far-future and wrong-purpose tokens all get the same 403', async (t) => {
  mkdirSync(folder)
  put('ims-scanner-1.0.0-release.apk')
  const logged = [t.mock.method(console, 'log'), t.mock.method(console, 'warn'), t.mock.method(console, 'error')]
  const nowSeconds = Math.floor(Date.now() / 1000)
  const soon = nowSeconds + 600
  const good = link.signScannerAppLinkToken().token
  const [expiry, mac] = good.split('.')
  const refused: Record<string, string | undefined> = {
    missing: undefined,
    empty: '',
    malformed: 'nonsense',
    'no signature': expiry,
    expired: link.signScannerAppLinkToken(Date.now() - 16 * 60 * 1000).token,
    'changed signature': `${expiry}.${mac.slice(0, -1)}${mac.endsWith('0') ? '1' : '0'}`,
    'changed expiry': `${Number(expiry) + 1}.${mac}`,
    'far future': link.signScannerAppLinkToken(Date.now() + 60 * 60 * 1000).token,
    'no purpose': `${soon}.${hmac(String(soon))}`,
    'another purpose': `${soon}.${hmac(`other-feature:v1:${soon}`)}`,
    'trailing text': `${good}x`,
  }
  for (const [name, token] of Object.entries(refused)) {
    const response = await scan(token)
    assert.equal(response.status, 403, name)
    assert.equal(response.headers.get('content-disposition'), null, name)
    assert.equal(await response.text(), 'This link has expired. Show a new QR code in Settings > Scanners.', name)
  }
  // The control for the hand-made ones above: the same construction with the right prefix is accepted.
  assert.equal((await scan(`${soon}.${hmac(`scanner-app-link:v1:${soon}`)}`)).status, 200)
  for (const method of logged) assert.equal(ownLines(method.mock.calls), 0)
})

test('a valid link answers 404 when nothing is published', async () => {
  assert.equal((await scan(link.signScannerAppLinkToken().token)).status, 404)
})

test('no QR code without settings.users, without an https public URL, or with nothing published', async () => {
  mkdirSync(folder)
  put('ims-scanner-1.0.0-release.apk')
  for (const role of ['MANAGER', 'WAREHOUSE', 'FINANCE', 'READONLY', 'SUPPLIER']) {
    session = as(role)
    await assert.rejects(action.createScannerAppLinkQr(), /Forbidden/, role)
  }
  session = as('ADMIN')
  for (const url of [null, 'http://ims.example.test']) {
    publicUrl = url
    const result = await action.createScannerAppLinkQr()
    assert.equal(result.ok, false, String(url))
    assert.match(result.ok ? '' : result.message, /https/)
  }
  publicUrl = 'https://ims.example.test'
  rmSync(folder, { recursive: true, force: true })
  assert.equal((await action.createScannerAppLinkQr()).ok, false)
  assert.deepEqual(encoded, [])
})
