import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { parseMintsoftTimestamp } from '../lib/connectors/mintsoft/api/london-time'
import { normalizeMintsoftReturn } from '../lib/connectors/mintsoft/api/normalizers'
import { MINTSOFT_RETURNS_MAX_PAGES, MINTSOFT_RETURNS_PAGE_LIMIT, readMintsoftReturnsPaged } from '../lib/connectors/mintsoft/api/client'

const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ ReturnId: from + i, SKU: 'A', Qty: 1 }))

describe('offsetless Mintsoft timestamps are Europe/London', () => {
  it('BST: 12:41 London is 11:41Z', () => {
    assert.equal(parseMintsoftTimestamp('2026-06-19T12:41:13.2852041')?.toISOString(), '2026-06-19T11:41:13.285Z')
  })
  it('GMT: 12:41 London is 12:41Z', () => {
    assert.equal(parseMintsoftTimestamp('2026-01-15T12:41:13')?.toISOString(), '2026-01-15T12:41:13.000Z')
  })
  it('reads an explicit offset or Z as given', () => {
    assert.equal(parseMintsoftTimestamp('2026-06-19T12:41:13Z')?.toISOString(), '2026-06-19T12:41:13.000Z')
    assert.equal(parseMintsoftTimestamp('2026-06-19T12:41:13+02:00')?.toISOString(), '2026-06-19T10:41:13.000Z')
  })
  it('a nonexistent or doubled London time is unknown', () => {
    assert.equal(parseMintsoftTimestamp('2027-03-28T01:30:00'), null)
    assert.equal(parseMintsoftTimestamp('2026-10-25T01:30:00'), null)
  })
  it('garbage is null', () => {
    assert.equal(parseMintsoftTimestamp('not a date'), null)
  })
  it('the returns normaliser applies it to receivedAt', () => {
    assert.equal(normalizeMintsoftReturn({ ReturnId: 1, CreatedAt: '2026-06-19T12:41:13' })?.receivedAt, '2026-06-19T11:41:13.000Z')
    assert.equal(normalizeMintsoftReturn({ ReturnId: 1, CreatedAt: '2026-01-15T12:41:13' })?.receivedAt, '2026-01-15T12:41:13.000Z')
  })
})

describe('readMintsoftReturnsPaged', () => {
  const since = new Date('2026-11-01T00:00:00.000Z')
  it('stops at the first short page', async () => {
    const pages = [rows(1, 100), rows(101, 100), rows(201, 7)]
    const request = mock.fn(async (path: string) => ({ data: pages[Number(new URL(path, 'http://x').searchParams.get('PageNo')) - 1] }))
    const out = await readMintsoftReturnsPaged(request, since)
    assert.equal(out.length, 207)
    assert.equal(request.mock.callCount(), 3)
    assert.ok(String(request.mock.calls[0].arguments[0]).includes(`Limit=${MINTSOFT_RETURNS_PAGE_LIMIT}`))
    assert.ok(String(request.mock.calls[2].arguments[0]).includes('PageNo=3'))
  })
  it('one short page is one call', async () => {
    const request = mock.fn(async () => ({ data: rows(1, 3) }))
    assert.equal((await readMintsoftReturnsPaged(request, since)).length, 3)
    assert.equal(request.mock.callCount(), 1)
  })
  it('a response longer than the page size is the whole unpaged answer', async () => {
    const request = mock.fn(async () => ({ data: rows(1, 250) }))
    assert.equal((await readMintsoftReturnsPaged(request, since)).length, 250)
    assert.equal(request.mock.callCount(), 1)
  })
  it('an endpoint that ignores paging and repeats a full page does not loop', async () => {
    const request = mock.fn(async () => ({ data: rows(1, 100) }))
    assert.equal((await readMintsoftReturnsPaged(request, since)).length, 100)
    assert.equal(request.mock.callCount(), 2)
  })
  it('warns when the page cap is hit', async () => {
    const warn = mock.method(console, 'warn', () => {})
    let n = 0
    const request = mock.fn(async () => ({ data: rows((n += 100), 100) }))
    const out = await readMintsoftReturnsPaged(request, since)
    assert.equal(request.mock.callCount(), MINTSOFT_RETURNS_MAX_PAGES)
    assert.equal(out.length, MINTSOFT_RETURNS_MAX_PAGES * 100)
    assert.ok(String(warn.mock.calls[0].arguments[0]).includes('page cap reached'))
    warn.mock.restore()
  })
  it('an error fails the read', async () => {
    await assert.rejects(readMintsoftReturnsPaged(async () => ({ error: 'boom' }), since), /boom/)
  })
})
