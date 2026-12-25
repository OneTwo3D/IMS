import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'

import { getAllCronJobs } from '@/lib/cron-jobs'

/**
 * Every doc table that states a cron endpoint's cadence must agree with the schedule the registry defaults to
 * (`defaultSchedule` in lib/cron-jobs/*.ts). Comparing each table with the registry also makes the tables agree with each
 * other, so changing a schedule and updating only one table fails here.
 *
 * Tables are allowed to be partial: help-docs/settings.md is the full list (checked for completeness below), the Xero
 * table in help-docs/xero-sync.md and the installer table in docs/installation.md list only the jobs they discuss.
 *
 * NOTHING IS SKIPPED BY ITS SHAPE. The only rows not compared are the endpoints named in NOT_REGISTRY_ENDPOINTS. Every
 * other row must name a registered job and state its cadence in one of the spellings `canonicalFromDoc` reads in full, so
 * a mistyped endpoint or wording such as "Twice daily at 02:00 and 14:00" fails instead of passing unread.
 */
const DOC_FILES = ['help-docs/settings.md', 'help-docs/xero-sync.md', 'docs/installation.md'] as const

/** Endpoints with no registry default to compare with. A variable or retired cadence is allowed for these alone. */
const NOT_REGISTRY_ENDPOINTS: Readonly<Record<string, string>> = {
  'accounting-fx-revaluation': 'retired: answers a skip and is not in the Scheduler',
  'email-outbox': "scheduled from the server's own cron",
  'hs-classify': "scheduled from the server's own cron, at a variable cadence",
}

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

/**
 * The WHOLE cell must be read: a cadence, optionally "once switched on", optionally one note in brackets. A note may not
 * state another time or cadence; a cron expression quoted in it must say the same thing as the words.
 */
function canonicalFromDoc(cell: string): string | null {
  const text = cell.replace(/\*\*/g, '').trim()
  const parts = /^(every (\d+) ?min(?:ute)?s?|hourly(?: at :(\d{2})| \(at :(\d{2})\))?|daily(?: at (\d{2}:\d{2})| \((\d{2}:\d{2})(?: by default)?\))|(\d{2}:\d{2}))(?: once switched on)?(?: \(([^()]*)\))?$/i.exec(text)
  if (!parts) return null
  const [, , every, at, bracketedAt, dailyAt, dailyBracketed, bare, note = ''] = parts
  const cron = /`([^`]*)`/.exec(note)?.[1]
  if (/\d:\d\d|:\d\d|\b(?:every|hourly|daily|twice|weekly|monthly)\b/i.test(note.replace(/`[^`]*`/g, ''))) return null
  const minute = at ?? bracketedAt
  let stated: string
  if (every) stated = `every ${Number(every)} min`
  else if (dailyAt ?? dailyBracketed ?? bare) stated = `daily:${dailyAt ?? dailyBracketed ?? bare}`
  // "Hourly" with no minute takes it from the quoted expression, else the top of the hour.
  else if (minute === undefined && cron !== undefined && canonicalFromCron(cron)?.startsWith('hourly:')) stated = canonicalFromCron(cron)!
  else stated = `hourly:${Number(minute ?? 0)}`
  return cron === undefined || canonicalFromCron(cron) === stated ? stated : null
}

type DocRow = { file: string; slug: string; cadenceCell: string }

function rowsOf(file: string): DocRow[] {
  const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
  const rows: DocRow[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    const endpointIndex = cells.findIndex((cell) => /^`\/api\/cron\//.test(cell))
    if (endpointIndex === -1) continue
    // The whole rest of the cell, so a mistyped or decorated endpoint is an unknown one rather than no row at all.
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

/** What is wrong with a table's rows. */
function problemsIn(rows: DocRow[]): string[] {
  const problems: string[] = []
  for (const { file, slug, cadenceCell } of rows) {
    if (Object.hasOwn(NOT_REGISTRY_ENDPOINTS, slug)) continue
    const job = registry.get(slug)
    if (!job) {
      problems.push(`${slug}: ${file} names an endpoint that is neither a registered job nor exempted by name`)
      continue
    }
    const stated = canonicalFromDoc(cadenceCell)
    const actual = canonicalFromCron(job.defaultSchedule)
    if (stated === null) problems.push(`${slug}: ${file} says "${cadenceCell}", which is not a recognised fixed cadence`)
    else if (stated !== actual) problems.push(`${slug}: ${file} says "${cadenceCell}" (${stated}), registry is ${job.defaultSchedule} (${actual})`)
  }
  return problems
}

test('the guard rejects wording it cannot read and endpoints it does not know', () => {
  const row = (slug: string, cadenceCell: string) => problemsIn([{ file: 'x.md', slug, cadenceCell }])
  assert.equal(registry.get('accounting-daily-batch')?.defaultSchedule, '0 2 * * *', 'precondition')
  assert.deepEqual(row('accounting-daily-batch', 'Daily at 02:00'), [])
  for (const cell of [
    'Twice daily at 02:00 and 14:00',
    'Daily at 02:00 and 14:00',
    'Daily at 02:00 (and 14:00)',
    'Daily at 02:00 (`0 14 * * *`)',
    'Every 15-30 min',
    'Weekly',
    '—',
    '',
  ]) {
    assert.match(row('accounting-daily-batch', cell).join(), /not a recognised fixed cadence/, cell)
  }
  assert.match(row('accounting-daily-bach', 'Daily at 02:00').join(), /neither a registered job nor exempted/)
  assert.deepEqual(row('hs-classify', 'Every 15-30 min'), [])
})

test('every exemption names a live endpoint the registry does not schedule', () => {
  const documented = new Set(DOC_FILES.flatMap((file) => rowsOf(file).map((row) => row.slug)))
  for (const slug of Object.keys(NOT_REGISTRY_ENDPOINTS)) {
    assert.ok(existsSync(new URL(`../../app/api/cron/${slug}`, import.meta.url)), `${slug}: no such route`)
    assert.ok(!registry.has(slug), `${slug} is a registered job and must be compared`)
    assert.ok(documented.has(slug), `${slug}: no table names it any more`)
  }
})

for (const file of DOC_FILES) {
  test(`${file}: every stated cron cadence matches the registry default`, () => {
    const rows = rowsOf(file)
    const compared = rows.filter((row) => registry.has(row.slug)).length
    assert.ok(compared >= 3, `compared too few rows in ${file}: ${compared}`)
    assert.deepEqual(problemsIn(rows), [])
  })
}

test('help-docs/settings.md lists every registered cron job', () => {
  const documented = new Set(rowsOf('help-docs/settings.md').map((row) => row.slug))
  const missing = [...registry.keys()].filter((slug) => !documented.has(slug))
  assert.deepEqual(missing, [])
})
