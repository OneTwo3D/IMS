import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUSINESS_DAY_ZONE_LABEL, businessDateYmd } from '@/lib/business-date'
import { londonPeriod } from '@/lib/domain/math/london-period'
import { getInventoryAgingReport, type InventoryHealthReportClient } from '@/lib/domain/inventory/inventory-health-reports'

const NOW = new Date('2026-07-15T12:00:00.000Z')

test('report filters name the zone their days are measured in', () => {
  assert.equal(BUSINESS_DAY_ZONE_LABEL, 'London')
})

test('BST quarter: "1 Apr - 30 Jun" is London days, so 00:30 BST on 1 Jul is out and 00:30 BST on 1 Apr is in', () => {
  const p = londonPeriod({ dateFrom: '2026-04-01', dateTo: '2026-06-30' }, NOW, 30)
  assert.equal(p.dateFrom.toISOString(), '2026-03-31T23:00:00.000Z') // London midnight 1 Apr (BST)
  assert.equal(p.dateToExclusive.toISOString(), '2026-06-30T23:00:00.000Z') // London midnight 1 Jul
  const inPeriod = (iso: string) => new Date(iso) >= p.dateFrom && new Date(iso) < p.dateToExclusive
  assert.equal(inPeriod('2026-06-30T23:30:00.000Z'), false) // 00:30 BST 1 Jul
  assert.equal(inPeriod('2026-06-30T22:59:59.999Z'), true) // 23:59:59 BST 30 Jun
  assert.equal(inPeriod('2026-03-31T23:30:00.000Z'), true) // 00:30 BST 1 Apr
  assert.equal(inPeriod('2026-03-31T22:59:59.999Z'), false)
})

test('GMT winter: London day equals the UTC day', () => {
  const p = londonPeriod({ dateFrom: '2026-12-01', dateTo: '2026-12-31' }, NOW, 30)
  assert.equal(p.dateFrom.toISOString(), '2026-12-01T00:00:00.000Z')
  assert.equal(p.dateToExclusive.toISOString(), '2027-01-01T00:00:00.000Z')
})

test('a non-UK zone changes the calendar day around midnight', () => {
  const instant = new Date('2026-06-30T23:30:00.000Z')
  assert.equal(businessDateYmd(instant, 'Europe/London'), '2026-07-01')
  assert.equal(businessDateYmd(instant, 'America/New_York'), '2026-06-30') // 19:30 EDT
  assert.equal(businessDateYmd(instant, 'Pacific/Auckland'), '2026-07-01') // 11:30 NZST
  assert.equal(businessDateYmd(new Date('2026-12-31T23:30:00.000Z'), 'Asia/Tokyo'), '2027-01-01')
})

function agingClient(): InventoryHealthReportClient {
  const unused = { findMany: async () => [] }
  return { stockLevel: unused, stockMovement: unused, costLayer: unused, cogsEntry: unused } as unknown as InventoryHealthReportClient
}

test('a date-only as-of is the end of that London day: 22:59:59.999Z in BST, 23:59:59.999Z in GMT', async () => {
  for (const [asOf, expected] of [['2026-06-01', '2026-06-01T22:59:59.999Z'], ['2026-12-01', '2026-12-01T23:59:59.999Z']] as const) {
    const report = await getInventoryAgingReport({ includeCost: true, asOf }, { paginate: false, deps: { client: agingClient(), now: () => NOW } })
    assert.equal(report.asOf, expected)
  }
})
