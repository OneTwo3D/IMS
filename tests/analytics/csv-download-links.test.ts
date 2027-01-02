import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { reportCsvHref } from '@/app/(dashboard)/analytics/_components/report-utils'

// The dashboard's CSV links give data rows only: no metadata rows at the foot of the file. They still ask for the
// report's notices, which say what a replenishment or manufacturing file left out.

test('the shared download href asks for notices, not metadata rows, and keeps the report filters', () => {
  const href = reportCsvHref('/api/export/sales-analytics', new URLSearchParams({ dateFrom: '2026-01-01', page: '3' }), { report: 'sales' })
  const url = new URL(href, 'https://ims.test')
  assert.equal(url.pathname, '/api/export/sales-analytics')
  assert.equal(url.searchParams.get('metadata'), null)
  assert.equal(url.searchParams.get('notices'), '1')
  assert.equal(url.searchParams.get('report'), 'sales')
  assert.equal(url.searchParams.get('dateFrom'), '2026-01-01')
})

test('no in-app page asks an export for metadata rows', () => {
  const root = join(process.cwd(), 'app/(dashboard)')
  const asking = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.tsx') || file.endsWith('.ts'))
    .filter((file) => /metadata=1|metadata: 1/.test(readFileSync(join(root, file), 'utf8').replace(/^\s*(\*|\/\/).*$/gm, '')))
  assert.deepEqual(asking, [])
})
