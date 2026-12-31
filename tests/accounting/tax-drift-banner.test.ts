import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { TaxRateDriftBanner } from '@/app/(dashboard)/sync/tax-rate-drift-banner'
import { parseDriftSnapshot } from '@/lib/domain/accounting/tax-rate-drift-status'
import { computeSchemePostingDrift, type SchemeDriftMapping, type SchemeDriftRate } from '@/lib/connectors/xero/scheme-posting-drift'
import { buildDriftSnapshot, sweepTaxRateDrift, type TaxRateDriftSweepDeps } from '@/lib/connectors/xero/tax-rate-drift-sweeper'
import type { ImsSingleTaxRate } from '@/lib/connectors/xero/tax-rate-drift'
import { loadEuVatSeed } from '@/lib/tax/eu-vat-seed'
import { STORE, xeroType } from '../tax/eu-vat-fixtures'

const seed = loadEuVatSeed()
const declared = seed.rates.filter((r) => [220, 239, 112].includes(r.wooId))
const XERO = [
  xeroType('TAX131', 'DE IOSS VAT', '0.0000'), xeroType('TAX122', 'NO VOEC VAT', '0.0000'),
  xeroType('C220', 'DE VAT', '19.0000'), xeroType('TAX124', 'NO VAT', '25.0000'), xeroType('OUTPUT2', 'GB VAT (Income)', '20.0000'),
]
const mapping = (wooId: number): SchemeDriftMapping => {
  const r = seed.rates.find((x) => x.wooId === wooId)!
  return { externalTaxRateId: String(wooId), taxRateId: `r${wooId}`, storeIdentity: STORE, externalCountry: r.country, externalRatePct: r.ratePercent, externalClass: r.wooClass }
}
const rate = (wooId: number, over: Partial<SchemeDriftRate> = {}): SchemeDriftRate => {
  const r = seed.rates.find((x) => x.wooId === wooId)!
  return { taxRateId: `r${wooId}`, name: r.imsName, rate: (Number(r.ratePercent) / 100).toFixed(4), countryCode: r.imsCountry, taxCategory: r.taxCategory, active: true, usedFor: 'SALES', reverseCharge: false, accountingTaxType: r.accountingTaxType ?? `C${wooId}`, reportingCategory: r.reportingCategory, schemePostingTaxType: r.schemePostingTaxType, ...over }
}
const UNAPPLIED = { schemePostingTaxType: null, reportingCategory: 'OSS' }

async function banner(input: {
  scheme?: { rates: SchemeDriftRate[]; mappings?: SchemeDriftMapping[] }
  singles?: Array<{ taxRateId: string; rate: ImsSingleTaxRate }>
}): Promise<string> {
  const deps: TaxRateDriftSweepDeps = {
    loadImsProfiles: async () => [],
    fetchXeroTaxRates: async () => [],
    loadImsSingleRates: async () => input.singles ?? [],
    fetchXeroTaxTypes: async () => XERO,
    recordDrift: async () => {},
    ...(input.scheme
      ? { checkSchemePosting: async () => computeSchemePostingDrift({ declared, mappings: input.scheme!.mappings ?? [mapping(220), mapping(239), mapping(112)], rates: input.scheme!.rates, storeIdentity: STORE, xero: XERO }) }
      : {}),
  }
  const snapshot = JSON.stringify(buildDriftSnapshot(await sweepTaxRateDrift(deps)))
  const byTaxRateId = parseDriftSnapshot(snapshot, new Date().toISOString())
  return renderToStaticMarkup(createElement(TaxRateDriftBanner, { drift: { lastCheckedAt: null, byTaxRateId, count: Object.keys(byTaxRateId).length } }))
}

const text = (html: string) => html.replace(/<\/(td|th)>/g, ' | ').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ')
const differing = { taxRateId: 's1', rate: { name: 'GB Standard', taxType: 'OUTPUT2', rate: '0.1900', onSalesInvoices: true } }

test('a real difference names the rate and shows the IMS value beside the Xero value', async () => {
  const shown = text(await banner({ singles: [differing] }))
  assert.match(shown, /1 tax rate differs from Xero\./)
  assert.match(shown, /Tax rate \| What differs \| IMS \| Xero \|/)
  assert.match(shown, /GB Standard \| VAT percentage \| 19% \| 20% \|/)
  assert.match(shown, /an invoice sent to Xero on GB Standard would carry Xero's percentage, not the one in IMS\./)
  assert.doesNotMatch(shown, /EU/)
})

test('no invoice claim where the rate is on no sales invoice', async () => {
  const shown = text(await banner({ singles: [{ ...differing, rate: { ...differing.rate, onSalesInvoices: false } }] }))
  assert.match(shown, /19% \| 20%/)
  assert.doesNotMatch(shown, /invoice/i)
})

test('shop tax rates not linked for the EU set-up: no rate differs, and what to do', async () => {
  const shown = text(await banner({ scheme: { rates: [rate(220), rate(239), rate(112)], mappings: [mapping(239), mapping(112)] } }))
  assert.match(shown, /No VAT percentage differs here\./)
  assert.match(shown, /then confirm the matches \(administrators only\)\./)
  assert.doesNotMatch(shown, /differs? from Xero|invoice|EU VAT declaration|Woo rate|220/i)
})

test('EU set-up not switched on: one line, however many rates it would touch', async () => {
  const shown = text(await banner({ scheme: { rates: [rate(220, UNAPPLIED), rate(239, UNAPPLIED), rate(112, { ...UNAPPLIED, name: 'Zero' })] } }))
  assert.equal(shown.match(/not switched on yet/g)?.length, 1)
  assert.doesNotMatch(shown, /DE VAT|TAX131|Should be|differs from Xero|invoice/i)
})

test('once switched on, a rate that does not fit the set-up is named with what it has and what it should have', async () => {
  const shown = text(await banner({ scheme: { rates: [rate(220, { schemePostingTaxType: null }), rate(239), rate(112)] } }))
  assert.match(shown, /1 tax rate does not match the EU tax set-up\./)
  assert.match(shown, /DE VAT \| Tax type for IOSS\/VOEC sales \| not set \| DE IOSS VAT \|/)
  assert.doesNotMatch(shown, /not switched on|TAX131|differs from Xero/)
})

test('mixed: a real difference, unlinked shop rates and the set-up off are each said once', async () => {
  const shown = text(await banner({ singles: [differing], scheme: { rates: [rate(220, UNAPPLIED), rate(239, UNAPPLIED), rate(112, UNAPPLIED)], mappings: [mapping(220), mapping(239)] } }))
  assert.match(shown, /1 tax rate differs from Xero\./)
  assert.match(shown, /GB Standard \| VAT percentage \| 19% \| 20%/)
  assert.equal(shown.match(/not switched on yet/g)?.length, 1)
  assert.equal(shown.match(/are not linked correctly/g)?.length, 1)
})

test('nothing to report renders nothing', async () => {
  assert.equal(await banner({}), '')
})

test('a result recorded before differences were kept still names the rate, and claims nothing about invoices', () => {
  const byTaxRateId = parseDriftSnapshot(JSON.stringify([{ taxRateId: 't', name: 'Old', status: 'mismatch', lines: ['x'] }]), new Date().toISOString())
  const shown = text(renderToStaticMarkup(createElement(TaxRateDriftBanner, { drift: { lastCheckedAt: null, byTaxRateId, count: 1 } })))
  assert.match(shown, /Check needed on: Old/)
  assert.doesNotMatch(shown, /invoice/i)
})
