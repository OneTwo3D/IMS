import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'

import nextConfig from '@/next.config'
import {
  CSV_EXPORT_METADATA_HEADER,
  CSV_EXPORT_METADATA_TRUNCATED_HEADER,
  CSV_EXPORT_NOTICES_HEADER,
  CSV_EXPORT_NOTICES_TRUNCATED_HEADER,
  csvBufferedStreamResponse,
  csvBufferedStreamResponseFor,
  csvResponse,
  csvResponseFor,
  csvResponseWithNotices,
  toCsv,
} from '@/lib/csv'
import { sourceLimitCsvResponse } from '@/lib/csv-source-limit'
import { SourceScanTooLargeError } from '@/lib/security/source-scan-error'

// nginx reads ALL the response headers of the app into one buffer (4 KB by default) and answers 502/503 when they
// do not fit. These are the headers a real export carries: the ones the response itself sets, the static security
// headers of next.config.ts, and a reserve for what the server adds (status line, Date, Connection,
// Transfer-Encoding, Vary, Cache-Control).
const NGINX_DEFAULT_BUFFER_BYTES = 4096
const SERVER_ADDED_RESERVE_BYTES = 600

const line = (name: string, value: string) => Buffer.byteLength(`${name}: ${value}\r\n`, 'utf8')

async function staticHeaderBytes(): Promise<number> {
  const rules = await nextConfig.headers!()
  return rules.flatMap((rule) => rule.headers).reduce((sum, header) => sum + line(header.key, header.value), 0)
}

const responseHeaderBytes = (response: Response) => [...response.headers].reduce((sum, [name, value]) => sum + line(name, value), 0)

const decode = (response: Response, header: string) =>
  JSON.parse(Buffer.from(response.headers.get(header) ?? '', 'base64url').toString('utf8'))

const csv = toCsv([{ sku: 'SKU-1' }], ['sku'])
const rows = () => [{ sku: 'SKU-1' }]
const request = { url: 'https://ims.test/x?metadata=1' }
const filename = `${'inventory-costing-long-report-name'.repeat(2)}-2026-12-29.csv`
const longText = 'Refunds are shown beside the sales figures and are not deducted from them. '.repeat(60)
const nonAscii = 'Überfällige Lieferung — £100 € 📦 '.repeat(200)
const metadata = {
  generatedAt: '2026-12-29T10:00:00.000Z',
  dateFrom: '2026-01-01',
  refundTreatment: longText,
  note: nonAscii,
  openingQty: '10.000000',
  ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`totals.figure${i}`, '123456.000000'])),
}
const notices = Array.from({ length: 60 }, (_, i) => `${i}: ${'BOM-PRODUCT-SKU-0001, '.repeat(12)}`)

function builders(): Array<[string, () => Response]> {
  return [
    ['csvResponse', () => csvResponse(csv, filename, metadata, { includeMetadataRows: true })],
    ['csvResponseFor', () => csvResponseFor(request, csv, filename, metadata)],
    ['csvBufferedStreamResponse', () => csvBufferedStreamResponse(rows(), ['sku'], filename, metadata, { includeMetadataRows: true })],
    ['csvBufferedStreamResponseFor', () => csvBufferedStreamResponseFor(request, rows(), ['sku'], filename, metadata)],
    ['csvResponseWithNotices, many', () => csvResponseWithNotices(csv, filename, notices, { includeInBody: true })],
    ['csvResponseWithNotices, one huge', () => csvResponseWithNotices(csv, filename, ['y'.repeat(20000)])],
    ['csvResponseWithNotices, non-ASCII', () => csvResponseWithNotices(csv, filename, [nonAscii])],
    ['csvResponseWithNotices, escapes', () => csvResponseWithNotices(csv, filename, ['\u0001"\\'.repeat(3000)])],
    ['sourceLimitCsvResponse', () => sourceLimitCsvResponse(new SourceScanTooLargeError(`${longText}`, 50000), ['a', 'b'], filename)],
  ]
}

test('every CSV builder keeps the whole response header block below the nginx default buffer', async () => {
  const fixed = (await staticHeaderBytes()) + SERVER_ADDED_RESERVE_BYTES
  for (const [name, build] of builders()) {
    const total = fixed + responseHeaderBytes(build())
    assert.ok(total < NGINX_DEFAULT_BUFFER_BYTES, `${name}: ${total} bytes of headers`)
  }
})

test('a response carrying both the metadata and the notices header still fits', async () => {
  const both = csvResponse(csv, filename, metadata)
  const withNotices = csvResponseWithNotices(csv, filename, notices)
  for (const header of [CSV_EXPORT_NOTICES_HEADER, CSV_EXPORT_NOTICES_TRUNCATED_HEADER, 'Access-Control-Expose-Headers']) {
    both.headers.append(header, withNotices.headers.get(header)!)
  }
  const total = (await staticHeaderBytes()) + SERVER_ADDED_RESERVE_BYTES + responseHeaderBytes(both)
  assert.ok(total < NGINX_DEFAULT_BUFFER_BYTES, `${total} bytes of headers`)
})

test('a cut header is flagged and keeps the short facts', () => {
  const response = csvResponse(csv, filename, metadata)
  assert.equal(response.headers.get(CSV_EXPORT_METADATA_TRUNCATED_HEADER), 'true')
  const kept = decode(response, CSV_EXPORT_METADATA_HEADER)
  assert.equal(kept.metadataTruncated, true)
  assert.equal(kept.generatedAt, metadata.generatedAt)
  assert.equal(kept.dateFrom, metadata.dateFrom)
  assert.equal(kept.openingQty, '10.000000')

  const limit = sourceLimitCsvResponse(new SourceScanTooLargeError(longText, 50000), ['a', 'b'], filename)
  const meta = decode(limit, CSV_EXPORT_METADATA_HEADER)
  assert.equal(meta.reportNotComputed, true)
  assert.equal(meta.rowLimit, 50000)

  const huge = csvResponseWithNotices(csv, filename, [nonAscii])
  assert.equal(huge.headers.get(CSV_EXPORT_NOTICES_TRUNCATED_HEADER), 'true')
  const [first] = decode(huge, CSV_EXPORT_NOTICES_HEADER) as string[]
  assert.ok(first.length > 0 && nonAscii.startsWith(first), 'a prefix, with no character split in half')
})

test('the body rows carry the complete metadata and notices, whatever the headers were cut to', async () => {
  for (const [name, build] of builders().slice(0, 4)) {
    const body = await build().text()
    assert.ok(body.includes(`# refundTreatment,${longText}`), `${name}: full text`)
    assert.ok(body.includes('# totals.figure199,123456.000000'), `${name}: last key`)
    assert.ok(body.includes(nonAscii), `${name}: non-ASCII`)
    assert.ok(!body.includes('# metadataTruncated'), `${name}: nothing was cut`)
  }
  const body = await csvResponseWithNotices(csv, filename, notices, { includeInBody: true }).text()
  for (const notice of notices) assert.ok(body.includes(notice))
})
