import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { csvBufferedStreamResponseFor, csvReportResponse, csvResponse, csvResponseFor, csvResponseWithNotices, parseCsv } from '@/lib/csv'
import { sourceLimitCsvResponse } from '@/lib/csv-source-limit'
import { SourceScanTooLargeError } from '@/lib/security/source-scan-error'

// Report downloads start with the UTF-8 byte order mark, so Excel on Windows reads them as UTF-8. The files an importer
// reads back do not. `Response.text()` removes the mark, so these read the bytes.

const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer())
const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const marks = (body: Buffer) => body.toString('utf8').split('\uFEFF').length - 1
const request = { url: 'http://localhost/x' }

test('every report writer puts one mark at the start of the file', async () => {
  const responses = {
    csvReportResponse: csvReportResponse('name\r\nMüller', 'a.csv'),
    csvResponseFor: csvResponseFor(request, 'name\r\nMüller', 'a.csv'),
    stream: csvBufferedStreamResponseFor(request, [{ name: 'Müller' }], ['name'], 'a.csv'),
    notices: csvResponseWithNotices('name\r\nMüller', 'a.csv', ['left out'], { includeInBody: true }),
    noticesNotInBody: csvResponseWithNotices('name\r\nMüller', 'a.csv', ['left out']),
    sourceLimit: sourceLimitCsvResponse(new SourceScanTooLargeError('rows', 10, { rowCount: 11 }), ['name', 'x'], 'a.csv'),
  }
  for (const [name, response] of Object.entries(responses)) {
    const body = await bytes(response)
    assert.deepEqual(body.subarray(0, 3), BOM, name)
    assert.equal(marks(body), 1, name)
  }
})

test('the plain writer, which the round-trip exports use, adds none, and the import parser copes with one', async () => {
  assert.equal(marks(await bytes(csvResponse('name\r\nMüller', 'a.csv'))), 0)
  assert.deepEqual(parseCsv('\uFEFFname\r\nMüller'), [{ name: 'Müller' }])
})

test('each export route is either a report (marked) or a round-trip file (unmarked)', () => {
  const root = join(process.cwd(), 'app/api/export')
  const roundTrip = ['adjustments', 'bom-recipes', 'contacts', 'products', 'purchase-orders', 'sales', 'stock-levels', 'supplier-products', 'suppliers', 'transfers']
  const routes = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('route.ts'))
  for (const file of routes) {
    const source = readFileSync(join(root, file), 'utf8')
    const report = /\b(csvReportResponse|csvResponseFor|csvBufferedStreamResponseFor|csvResponseWithNotices)\(/.test(source)
    assert.equal(report, !roundTrip.includes(file.split('/')[0]!), file)
    if (report) assert.doesNotMatch(source, /\bcsvResponse\(/, `${file} writes a report file without the mark`)
  }
})
