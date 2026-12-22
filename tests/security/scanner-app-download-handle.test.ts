import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'

/**
 * The scanner app download opens the APK once: length and content come from that handle, and it is closed on every path.
 * The lookup is mocked so that its (earlier) size can disagree with the file, as after a republish of the same version.
 */
const root = mkdtempSync(path.join(os.tmpdir(), 'scanner-app-handle-'))
const folder = path.join(root, 'scanner-app')
mkdirSync(folder)
const apk = path.join(folder, 'ims-scanner-1.0.0-release.apk')

let staleSize = 0
mock.module('@/lib/mobile/app-download', {
  namedExports: { findLatestScannerApp: async () => ({ version: '1.0.0', filename: path.basename(apk), path: apk, size: staleSize }) },
})

const respond = async (request?: Request) => (await import('../../lib/mobile/app-download-response.ts')).latestScannerAppResponse(request)
const content = 'x'.repeat(4 * 1024 * 1024)

/** Descriptors of this process still open on anything in the folder, a replaced file included. */
const openHandles = () => readdirSync('/proc/self/fd').filter((fd) => {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`).startsWith(folder)
  } catch {
    return false
  }
}).length
const closed = async () => {
  for (let attempt = 0; attempt < 100 && openHandles() > 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 10))
  return openHandles() === 0
}
const skip = { skip: process.platform !== 'linux' && 'reads /proc/self/fd' }

test.beforeEach(() => {
  writeFileSync(apk, content)
  staleSize = content.length
})
test.after(() => rmSync(root, { recursive: true, force: true }))

test('a build republished after the lookup is served with its own length', async () => {
  staleSize = 5
  const response = await respond()
  assert.equal(response.headers.get('content-length'), String(content.length))
  assert.equal((await response.text()).length, content.length)
})

test('a build replaced during the download does not change what is being sent', async () => {
  const response = await respond()
  writeFileSync(`${apk}.new`, 'short')
  renameSync(`${apk}.new`, apk)
  assert.equal(response.headers.get('content-length'), String(content.length))
  assert.equal(await response.text(), content)
})

test('the handle is closed after a full download', skip, async () => {
  const response = await respond()
  await response.arrayBuffer()
  assert.ok(await closed())
})

test('the handle is closed when the body is cancelled part way', skip, async () => {
  const response = await respond()
  const reader = response.body!.getReader()
  await reader.read()
  assert.equal(openHandles(), 1)
  await reader.cancel()
  assert.ok(await closed())
})

test('the handle is closed when the client aborts', skip, async () => {
  const abort = new AbortController()
  const response = await respond(new Request('https://ims.example.test/api/scanner-app', { signal: abort.signal }))
  assert.equal(openHandles(), 1)
  abort.abort()
  assert.ok(await closed())
  await assert.rejects(response.arrayBuffer())
})

test('a request already aborted and a HEAD leave nothing open and send no body', skip, async () => {
  const abort = new AbortController()
  abort.abort()
  for (const request of [
    new Request('https://ims.example.test/api/scanner-app', { signal: abort.signal }),
    new Request('https://ims.example.test/api/scanner-app', { method: 'HEAD' }),
  ]) {
    const response = await respond(request)
    assert.equal(response.body, null)
    assert.equal(response.headers.get('content-length'), String(content.length))
    assert.equal(openHandles(), 0)
  }
})
