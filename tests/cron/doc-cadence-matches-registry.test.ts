import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { getAllCronJobs } from '@/lib/cron-jobs'

/**
 * Every doc table that states a cron endpoint's cadence must agree with the schedule the registry defaults to
 * (`defaultSchedule` in lib/cron-jobs/*.ts). Comparing each table with the registry also makes the tables agree with each
 * other, so changing a schedule and updating only one table fails here.
 *
 * Tables are allowed to be partial: help-docs/settings.md is the full list (checked for completeness below), the Xero
 * table in help-docs/xero-sync.md and the installer table in docs/installation.md list only the jobs they discuss.
 * A row whose cadence is not a fixed schedule (retired, a range such as "Every 15-30 min", a dash) is skipped.
 */
const DOC_FILES = ['help-docs/settings.md', 'help-docs/xero-sync.md', 'docs/installation.md'] as const

/** Canonical cadence: "every 5 min", "hourly:15", "daily:03:00". Null when the text is not a fixed schedule. */
function canonicalFromCron(expr: string): string | null {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [min, hour, dom, mon, dow] = parts
  if (dom !== '*' || mon !== '*' || dow !== '*') return null
  const every = /^\*\/(\d+)$/.exec(min)
  if (every && hour === '*') return `every ${every[1]} min`
  if (min === '*' && hour === '*') return 'every 1 min'
  if (/^\d+$/.test(min) && hour === '*') return `hourly:${Number(min)}`
  if (/^\d+$/.test(min) && /^\d+$/.test(hour)) return `daily:${hour.padStart(2, '0')}:${min.padStart(2, '0')}`
  return null
}

function canonicalFromDoc(cell: string): string | null {
  const text = cell.replace(/\*\*/g, '').trim()
  let m = /^every (\d+) ?min(?:ute)?s?\b(?!\s*-)/i.exec(text)
  if (m && !/^every \d+-\d+/i.test(text)) return `every ${Number(m[1])} min`
  m = /^hourly(?: \(?at :(\d{2})\)?)?/i.exec(text)
  if (m) {
    const explicit = /`(\d+) \* \* \* \*`/.exec(text)
    const minute = m[1] ?? /\(at :(\d{2})\)/.exec(text)?.[1] ?? explicit?.[1] ?? '0'
    return `hourly:${Number(minute)}`
  }
  m = /^daily(?: at| \()\s*(\d{2}:\d{2})/i.exec(text)
  if (m) return `daily:${m[1]}`
  m = /^(\d{2}:\d{2})\b/.exec(text)
  if (m) return `daily:${m[1]}`
  return null
}

type DocRow = { file: string; slug: string; cadenceCell: string }

function rowsOf(file: string): DocRow[] {
  const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
  const rows: DocRow[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    const endpointIndex = cells.findIndex((cell) => /^`\/api\/cron\/[a-z0-9-]+`$/.test(cell))
    if (endpointIndex === -1) continue
    const slug = cells[endpointIndex].replace(/^`\/api\/cron\//, '').replace(/`$/, '')
    rows.push({ file, slug, cadenceCell: cadenceColumn(file, cells) })
  }
  return rows
}

/** settings.md: Endpoint | Purpose | Default frequency | On; xero-sync.md: Endpoint | Schedule | Purpose; installation.md: Time | Endpoint | Purpose. */
function cadenceColumn(file: string, cells: string[]): string {
  if (file === 'help-docs/settings.md') return cells[2] ?? ''
  if (file === 'help-docs/xero-sync.md') return cells[1] ?? ''
  return cells[0] ?? ''
}

const registry = new Map(getAllCronJobs().map((job) => [job.slug, job]))

test('cadence helpers normalise the documented spellings', () => {
  assert.equal(canonicalFromDoc('Every 5 min'), 'every 5 min')
  assert.equal(canonicalFromDoc('Every 5 minutes'), 'every 5 min')
  assert.equal(canonicalFromDoc('Every 15-30 min'), null)
  assert.equal(canonicalFromDoc('Hourly'), 'hourly:0')
  assert.equal(canonicalFromDoc('Hourly (at :25)'), 'hourly:25')
  assert.equal(canonicalFromDoc('Hourly at :15 (`15 * * * *`, **off** by default)'), 'hourly:15')
  assert.equal(canonicalFromDoc('Daily at 07:00'), 'daily:07:00')
  assert.equal(canonicalFromDoc('Daily (02:00 by default)'), 'daily:02:00')
  assert.equal(canonicalFromDoc('01:00 (the installer bootstrap)'), 'daily:01:00')
  assert.equal(canonicalFromDoc('**Retired** (do not schedule)'), null)
  assert.equal(canonicalFromCron('*/5 * * * *'), 'every 5 min')
  assert.equal(canonicalFromCron('15 * * * *'), 'hourly:15')
  assert.equal(canonicalFromCron('30 5 * * *'), 'daily:05:30')
})

for (const file of DOC_FILES) {
  test(`${file}: every stated cron cadence matches the registry default`, () => {
    const rows = rowsOf(file)
    assert.ok(rows.length >= 4, `expected cron rows in ${file}, found ${rows.length}`)
    const mismatches: string[] = []
    let compared = 0
    for (const row of rows) {
      const job = registry.get(row.slug)
      const stated = canonicalFromDoc(row.cadenceCell)
      // Endpoints scheduled from the server's own cron are not registry jobs and have no default to compare.
      if (!job) continue
      if (stated === null) continue
      compared += 1
      const actual = canonicalFromCron(job.defaultSchedule)
      if (stated !== actual) mismatches.push(`${row.slug}: ${file} says "${row.cadenceCell}" (${stated}), registry is ${job.defaultSchedule} (${actual})`)
    }
    assert.ok(compared >= 3, `compared too few rows in ${file}: ${compared}`)
    assert.deepEqual(mismatches, [])
  })
}

test('help-docs/settings.md lists every registered cron job', () => {
  const documented = new Set(rowsOf('help-docs/settings.md').map((row) => row.slug))
  const missing = [...registry.keys()].filter((slug) => !documented.has(slug))
  assert.deepEqual(missing, [])
})
