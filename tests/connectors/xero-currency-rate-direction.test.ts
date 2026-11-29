import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'

import type { BillData, CreditNoteData, InvoiceData } from '@/lib/connectors/types'
import { buildPurchaseBillPayload } from '@/lib/connectors/xero/bills'
import { buildXeroPurchaseCreditNote } from '@/lib/connectors/xero/credit-notes'
import { imsRateToXeroCurrencyRate, xeroCurrencyRateOrRefuse, xeroDocumentAmountToBase } from '@/lib/connectors/xero/fx'
import { buildSalesInvoicePayload } from '@/lib/connectors/xero/invoices'
import { toDecimal } from '@/lib/domain/math/decimal'

/**
 * THE DIRECTION OF XERO'S `CurrencyRate`, PINNED TO WHAT XERO ITSELF HOLDS.
 *
 * Xero's CurrencyRate is units of the FOREIGN (document) currency per ONE unit of the organisation's base currency: the same convention as IMS's
 * fxRateToBase ("1 base = rate foreign"). IMS once sent the reciprocal; nothing foreign had been sent when that was found. This file makes an
 * inversion, anywhere it could re-enter, go red:
 *
 *  1. RECORDED: three foreign bills read (read-only, 2026-11-22) from the live organisation, base GBP, reduced to the fields this test needs. Each
 *     rate is the market quote of foreign per GBP; its reciprocal is not. IMS's own fx_rates USD rate of that day (1.3125) is sent as is and sits
 *     next to Xero's recorded USD rate, never next to its reciprocal.
 *  2. ARITHMETIC: a USD 1,000 bill at fxRateToBase 1.3125 carries CurrencyRate 1.3125 and is GBP 761.90 in Xero's arithmetic (amount / rate), the
 *     figure IMS books (amount / fxRateToBase). The reconciliation pack's read helper (R12) divides the same way.
 *  3. EVERY SENDER: the invoice, bill and supplier credit note builders and the payment/refund rate function (sales credit notes and payments
 *     are driven end to end in xero-foreign-document-rate.test.ts and xero-payment-currency-rate.test.ts) carry the rate as is.
 *  4. CENSUS: every place in lib/, app/ and scripts/ that writes a Xero `CurrencyRate` field is listed per write (file and expression), each takes its value from the one helper in fx.ts, and no
 *     reciprocal of a rate (`1 / rate` or `Decimal(1).div(rate)`) appears anywhere in lib/, app/ or scripts/.
 *
 * Named mutations (each shown red, restored from a copy):
 *  a  helper-inverts        imsRateToXeroCurrencyRate returns 1 / rate again: arms 1, 2 and 3 go red
 *  b  r12-multiplies        xeroDocumentAmountToBase multiplies by the rate again: arm 2 goes red
 *  c  sender-bypasses       a builder computes its own CurrencyRate (e.g. `1 / data.currencyRateToBase`): the census arm goes red
 *  d  bare-reciprocal       bills.ts builds `toDecimal(1).div(data.fx ?? 1)` (a divisor not spelled like a rate) and writes a value computed from it: the per-write
 *                           census and the bare-reciprocal census go red (the qualified reciprocal census alone let this through)
 *  e  write-in-app          `{ CurrencyRate: 1 / 2 }` added to a file in app/: the per-write census goes red (it used to scan lib/ only)
 */

// ---- 1. recorded Xero payloads -------------------------------------------------------------------------------------------------------

/** Xero-shaped (GET /Invoices) rows of the live organisation (base GBP), recorded 2026-11-22, only the fields the test uses. */
const RECORDED_XERO_BILLS = [
  { Type: 'ACCPAY', InvoiceNumber: 'PI260907OTD', DateString: '2026-09-07T00:00:00', CurrencyCode: 'USD', CurrencyRate: 1.352650993 },
  { Type: 'ACCPAY', InvoiceNumber: 'POQ468', CurrencyCode: 'EUR', CurrencyRate: 1.1835295458 },
  { Type: 'ACCPAY', InvoiceNumber: 'INV20261102001', CurrencyCode: 'CNY', CurrencyRate: 8.937375334 },
] as const

/** Broad bands for foreign units per ONE GBP in 2026 (and, by construction, far from the reciprocal of each). */
const FOREIGN_PER_GBP_BAND: Record<string, [number, number]> = { USD: [1.1, 1.6], EUR: [1.0, 1.35], CNY: [7.5, 11] }

/** IMS fx_rates, GBP to USD, 2026-11-22. */
const IMS_USD_RATE_TO_BASE = 1.3125

test('RECORDED: Xero holds foreign per GBP (the market quote), never its reciprocal', () => {
  for (const bill of RECORDED_XERO_BILLS) {
    const [low, high] = FOREIGN_PER_GBP_BAND[bill.CurrencyCode]!
    assert.ok(bill.CurrencyRate >= low && bill.CurrencyRate <= high, `${bill.InvoiceNumber}: ${bill.CurrencyRate} ${bill.CurrencyCode} per GBP`)
    const reciprocal = 1 / bill.CurrencyRate
    assert.ok(reciprocal < low || reciprocal > high, `${bill.InvoiceNumber}: the reciprocal ${reciprocal} is not a ${bill.CurrencyCode}-per-GBP rate`)
  }
})

test('RECORDED: the rate IMS sends for its own USD rate sits next to Xero\'s recorded USD rate, and the old inverted one does not', () => {
  const xeroUsd = RECORDED_XERO_BILLS.find((b) => b.CurrencyCode === 'USD')!.CurrencyRate
  const sent = imsRateToXeroCurrencyRate(IMS_USD_RATE_TO_BASE)!
  assert.equal(sent, 1.3125)
  assert.ok(Math.abs(sent / xeroUsd - 1) < 0.1, `IMS sends ${sent}, Xero holds ${xeroUsd} for USD: the same direction`)
  const inverted = 1 / IMS_USD_RATE_TO_BASE
  assert.ok(Math.abs(inverted / xeroUsd - 1) > 0.3, 'the reciprocal (the old, wrong direction) is nowhere near what Xero holds')
  // Every recorded rate goes round the helper unchanged (to Xero's six places): it is the convention Xero reads back.
  for (const bill of RECORDED_XERO_BILLS) assert.equal(imsRateToXeroCurrencyRate(bill.CurrencyRate), Math.round(bill.CurrencyRate * 1e6) / 1e6, bill.InvoiceNumber)
})

// ---- 2. Xero's arithmetic --------------------------------------------------------------------------------------------------------------

const bill = (extra: Partial<BillData> = {}): BillData => ({
  invoiceNumber: 'B-USD-1', contactName: 'Supplier', date: '2026-11-22', currency: 'USD',
  lines: [{ description: 'Goods', quantity: 1, unitAmount: 1000, accountCode: '630', taxType: 'INPUT2' }], ...extra,
}) as BillData

test('ARITHMETIC: a USD 1,000 bill at fxRateToBase 1.3125 carries CurrencyRate 1.3125 and books GBP 761.90 in Xero (amount / rate), as IMS does', () => {
  const payload = buildPurchaseBillPayload(bill({ currencyRateToBase: IMS_USD_RATE_TO_BASE }), 'AUTHORISED', 'c1', 'GBP')
  assert.equal(payload.CurrencyRate, 1.3125)
  const rate = String(payload.CurrencyRate)
  // Xero's base figure, by the pack's read helper, and IMS's own (foreign / fxRateToBase): the same GBP 761.90.
  const xeroGbp = xeroDocumentAmountToBase(toDecimal(1000), rate).toDecimalPlaces(2)
  const imsGbp = toDecimal(1000).div(IMS_USD_RATE_TO_BASE).toDecimalPlaces(2)
  assert.equal(xeroGbp.toFixed(2), '761.90')
  assert.equal(imsGbp.toFixed(2), '761.90')
  // The inverted rate (0.761905) would have booked GBP 1,312.50, and the multiplying read would have reported GBP 1,312.50 too.
  assert.notEqual(xeroDocumentAmountToBase(toDecimal(1000), String(Math.round((1 / IMS_USD_RATE_TO_BASE) * 1e6) / 1e6)).toDecimalPlaces(2).toFixed(2), '761.90')
  assert.equal(xeroDocumentAmountToBase(toDecimal(50), '1.25').toFixed(2), '40.00', 'EUR 50 at 1.25 is GBP 40')
})

// ---- 3. every sender ---------------------------------------------------------------------------------------------------------------------

test('EVERY SENDER carries the rate as is: invoice, bill, supplier credit note, and the payment / refund rate', () => {
  const invoice = { invoiceNumber: 'INV-1', contactName: 'Customer', date: '2026-11-22', currency: 'USD', currencyRateToBase: IMS_USD_RATE_TO_BASE, lines: [{ itemCode: 'SKU-1', description: 'Widget', quantity: 1, unitAmount: 10, accountCode: '200', taxType: 'OUTPUT2' }] } as unknown as InvoiceData
  const credit = { creditNoteNumber: 'SCN-1', contactName: 'Supplier', date: '2026-11-22', currency: 'USD', currencyRateToBase: IMS_USD_RATE_TO_BASE, lines: [{ description: 'Credit', quantity: 1, unitAmount: 10, accountCode: '630', taxType: 'INPUT2' }] } as unknown as CreditNoteData
  assert.equal(buildSalesInvoicePayload(invoice, 'AUTHORISED', 'c1', new Set(), 'GBP').CurrencyRate, 1.3125)
  assert.equal(buildPurchaseBillPayload(bill({ currencyRateToBase: IMS_USD_RATE_TO_BASE }), 'AUTHORISED', 'c1', 'GBP').CurrencyRate, 1.3125)
  assert.equal(buildXeroPurchaseCreditNote(credit, 'AUTHORISED', 'c1', 'GBP').CurrencyRate, 1.3125)
  // The function every payment, bill payment and credit-note refund payment takes its CurrencyRate from (sync-processor xeroPaymentCurrencyRate).
  for (const what of ['INVOICE_PAYMENT payment', 'BILL_PAYMENT payment', 'CREDIT_NOTE_ALLOCATION payment']) {
    assert.equal(xeroCurrencyRateOrRefuse({ currency: 'USD', baseCurrency: 'GBP', rateToBase: IMS_USD_RATE_TO_BASE, what }), 1.3125, what)
  }
})

// ---- 4. census ---------------------------------------------------------------------------------------------------------------------------

const ROOT = process.cwd()

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    const stat = statSync(full, { throwIfNoEntry: false })
    if (!stat) return []
    if (stat.isDirectory()) return entry === 'generated' || entry === 'node_modules' ? [] : tsFiles(full)
    return entry.endsWith('.ts') || entry.endsWith('.tsx') ? [full] : []
  })
}

/** The code of a file with block and line comments blanked (string contents kept: none of the patterns below occur in strings). */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

/** What a `CurrencyRate` write looks like: a property assignment or an object key (`?:` in a type declaration is not a write). Captures the written expression. */
const CURRENCY_RATE_WRITE = /(?:\.CurrencyRate\s*=(?!=)\s*|\bCurrencyRate\s*:\s*)([^,;}\n]+)/g

/**
 * EVERY write of a Xero `CurrencyRate` field in lib/, app/ and scripts/ (an object key or a property assignment), PER WRITE: the file and the exact
 * expression written. Each expression is a rate that came out of `xeroCurrencyRateOrRefuse` (checked below), so a write of `1 / x` or of a
 * rate computed in place is a different expression, and a new write is a new line here.
 */
const EXPECTED_CURRENCY_RATE_WRITES: Record<string, string[]> = {
  'lib/connectors/xero/bills.ts': ['xeroCurrencyRate'],
  'lib/connectors/xero/credit-notes.ts': ['xeroCurrencyRate', 'xeroCurrencyRate', 'params.currencyRate'],
  'lib/connectors/xero/invoices.ts': ['xeroCurrencyRate'],
  'lib/connectors/xero/sync-processor.ts': ['paymentRate.currencyRate', 'billPaymentRate.currencyRate'],
}

/** Where each written expression takes its value from: a pattern the file (or, for a parameter, its caller) must contain. */
const RATE_PROVENANCE: Record<string, { file: string; pattern: RegExp; why: string }> = {
  xeroCurrencyRate: { file: '', pattern: /const\s+xeroCurrencyRate\s*=\s*xeroCurrencyRateOrRefuse\s*\(/, why: 'is assigned from xeroCurrencyRateOrRefuse' },
  'params.currencyRate': { file: 'lib/connectors/xero/sync-processor.ts', pattern: /currencyRate:\s*rate\.currencyRate/, why: 'is passed in by the refund-payment caller from xeroPaymentCurrencyRate' },
  'paymentRate.currencyRate': { file: '', pattern: /const\s+paymentRate\s*=\s*await\s+xeroPaymentCurrencyRate\s*\(/, why: 'comes from xeroPaymentCurrencyRate' },
  'billPaymentRate.currencyRate': { file: '', pattern: /const\s+billPaymentRate\s*=\s*await\s+xeroPaymentCurrencyRate\s*\(/, why: 'comes from xeroPaymentCurrencyRate' },
}

test('CENSUS: every Xero CurrencyRate write in lib/, app/ and scripts/ is listed with its expression, and each expression comes from the fx.ts helper', () => {
  const found: Record<string, string[]> = {}
  let scanned = 0
  for (const dir of ['lib', 'app', 'scripts']) {
    for (const file of tsFiles(join(ROOT, dir))) {
      scanned += 1
      const rel = relative(ROOT, file)
      const writes = [...code(readFileSync(file, 'utf8')).matchAll(CURRENCY_RATE_WRITE)].map((m) => m[1]!.trim())
      if (writes.length > 0) found[rel] = writes
    }
  }
  console.log(`precondition: ${scanned} files scanned, ${Object.values(found).reduce((a, b) => a + b.length, 0)} CurrencyRate writes in ${Object.keys(found).length} files`)
  assert.ok(scanned > 400, 'the scan saw lib, app and scripts')
  assert.deepEqual(found, EXPECTED_CURRENCY_RATE_WRITES, 'a new CurrencyRate write must take its value from xeroCurrencyRateOrRefuse and be listed here with its expression')
  for (const [rel, expressions] of Object.entries(EXPECTED_CURRENCY_RATE_WRITES)) {
    const text = code(readFileSync(join(ROOT, rel), 'utf8'))
    for (const expression of new Set(expressions)) {
      const provenance = RATE_PROVENANCE[expression]
      assert.ok(provenance, `${rel}: no provenance rule for the written expression "${expression}"`)
      const source = provenance.file === '' ? text : code(readFileSync(join(ROOT, provenance.file), 'utf8'))
      assert.match(source, provenance.pattern, `${rel}: "${expression}" ${provenance.why}`)
    }
  }
  // The payment rate function is the only source of the two payment expressions, and it takes its value from the helper.
  const processor = code(readFileSync(join(ROOT, 'lib/connectors/xero/sync-processor.ts'), 'utf8'))
  const paymentFn = processor.slice(processor.indexOf('async function xeroPaymentCurrencyRate('))
  assert.match(paymentFn.slice(0, paymentFn.indexOf('\n}\n')), /xeroCurrencyRateOrRefuse\s*\(/, 'xeroPaymentCurrencyRate takes its rate from the one helper')
  // The writer regex catches what it is for (so a clean census is not a vacuous one), and not a type declaration or a comparison.
  const wrote = (text: string) => [...text.matchAll(new RegExp(CURRENCY_RATE_WRITE.source, 'g'))].map((m) => m[1]!.trim())
  assert.deepEqual(wrote('invoice.CurrencyRate = toDecimal(1).div(r).toNumber()'), ['toDecimal(1).div(r).toNumber()'])
  assert.deepEqual(wrote("{ Account: a, CurrencyRate: 1 / rate, Reference: r }"), ['1 / rate'])
  assert.deepEqual(wrote('CurrencyRate?: number'), [])
  assert.deepEqual(wrote('if (x.CurrencyRate === 1) {}'), [])
})

/**
 * The two spellings of a rate's reciprocal: `1 / x.rate` and `Decimal(1).div(x.rate)` / `toDecimal(1).div(x.rate)`. The Decimal form is
 * qualified by what it divides by (a rate or a ...ToBase value): the bare `Decimal(1).div(` also builds one minor unit
 * (`toDecimal(1).div(toDecimal(10).pow(dp))`) or an equal share (`new Prisma.Decimal(1).div(lines.length)`), and about ten such legitimate
 * sites exist in lib/. Listing those would make the census flag correct code.
 */
const RECIPROCAL_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['1 / rate', /\b1\s*\/\s*\(?\s*[A-Za-z_$][\w$.!?]*(?:[Rr]ate|ToBase)\b/g],
  ['Decimal(1).div(rate)', /\b(?:Decimal|toDecimal)\(\s*1\s*\)\.div\(\s*[^)]*(?:[Rr]ate|ToBase)\b/g],
]

/**
 * WHERE A RATE IS HANDLED, NO RECIPROCAL AT ALL. The qualified patterns above cannot see `Decimal(1).div(x)` when `x` is not spelled like a rate
 * (the mutation `toDecimal(1).div(data.fx)` in bills.ts passed them). In the files that build, convert or guard a Xero rate there is no
 * legitimate bare `Decimal(1).div(` (a minor unit or an equal share is built elsewhere), so here the bare forms are refused: `Decimal(1).div(`,
 * `1 / x` and `.pow(-1)`. Every file of the Xero connector is covered, with the two domain files that read or stamp the document rate.
 */
const RATE_HANDLING_FILES = [
  ...readdirSync(join(ROOT, 'lib/connectors/xero')).filter((name) => name.endsWith('.ts')).map((name) => `lib/connectors/xero/${name}`),
  'lib/domain/accounting/foreign-currency-rate-guard.ts',
  'lib/domain/purchasing/purchase-bill-fx.ts',
]
const BARE_RECIPROCAL_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['Decimal(1).div(', /\b(?:Decimal|toDecimal)\(\s*1\s*\)\s*\.div\(/g],
  ['1 / x', /(?<![\w.])1\s*\/\s*[A-Za-z_$(]/g],
  ['.pow(-1)', /\.pow\(\s*-\s*1\s*\)/g],
]

test('CENSUS: no reciprocal of any kind in the files that build, convert or guard a Xero rate', () => {
  assert.ok(RATE_HANDLING_FILES.length > 15, `the Xero connector files were listed (${RATE_HANDLING_FILES.length})`)
  assert.ok(RATE_HANDLING_FILES.includes('lib/connectors/xero/bills.ts') && RATE_HANDLING_FILES.includes('lib/connectors/xero/fx.ts'))
  for (const rel of RATE_HANDLING_FILES) {
    const text = code(readFileSync(join(ROOT, rel), 'utf8'))
    for (const [name, pattern] of BARE_RECIPROCAL_PATTERNS) {
      const hits = text.match(pattern)
      assert.equal(hits, null, `${rel} (${name}): ${hits?.join(', ')}`)
    }
  }
  // The patterns catch what they are for, including the spelling the qualified census missed.
  const matches = (i: number, text: string) => new RegExp(BARE_RECIPROCAL_PATTERNS[i]![1].source).test(text)
  assert.ok(matches(0, 'const x = toDecimal(1).div(data.fx)'), 'a divisor not spelled like a rate')
  assert.ok(matches(0, 'new Prisma.Decimal( 1 )\n  .div(foo)'))
  assert.ok(matches(1, 'const x = 1 / data.fx'))
  assert.ok(matches(1, 'x = 1/(a)'))
  assert.ok(!matches(1, 'x = 21 / 3 + a.1 / b'), 'a longer number is not a one')
  assert.ok(matches(2, 'rate.pow(-1)'))
  assert.ok(!matches(0, 'toDecimal(10).div(rate)'), 'a quotient with a numerator that is not one')
})

test('CENSUS: no reciprocal of a rate anywhere in lib/, app/ or scripts/, and the helper itself does not divide', () => {
  const dirs = ['lib', 'app', 'scripts']
  const scanned: Record<string, number> = {}
  for (const dir of dirs) {
    for (const file of tsFiles(join(ROOT, dir))) {
      scanned[dir] = (scanned[dir] ?? 0) + 1
      const text = code(readFileSync(file, 'utf8'))
      for (const [name, pattern] of RECIPROCAL_PATTERNS) {
        const hits = text.match(pattern)
        assert.equal(hits, null, `${relative(ROOT, file)} (${name}): ${hits?.join(', ')}`)
      }
    }
  }
  console.log(`precondition: reciprocal census scanned ${JSON.stringify(scanned)}`)
  assert.ok((scanned.lib ?? 0) > 200 && (scanned.app ?? 0) > 50 && (scanned.scripts ?? 0) > 20, `the scan saw the three trees (${JSON.stringify(scanned)})`)
  // The patterns catch what they are for (so a clean scan is not a vacuous one), and not a minor unit.
  const matches = (i: number, text: string) => new RegExp(RECIPROCAL_PATTERNS[i]![1].source).test(text)
  assert.ok(matches(0, 'const x = 1 / data.currencyRateToBase'))
  assert.ok(matches(1, 'const x = toDecimal(1).div(order.fxRateToBase)'))
  assert.ok(matches(1, 'new Prisma.Decimal(1).div(settlementRate)'))
  assert.ok(!matches(1, 'toDecimal(1).div(toDecimal(10).pow(dp))'), 'a minor unit is not a reciprocal of a rate')
  const helper = code(readFileSync(join(ROOT, 'lib/connectors/xero/fx.ts'), 'utf8'))
  const body = helper.slice(helper.indexOf('export function imsRateToXeroCurrencyRate'), helper.indexOf('export class XeroForeignCurrencyRateError'))
  assert.ok(body.length > 0)
  assert.doesNotMatch(body, /\/\s*n\b|1\s*\//, 'imsRateToXeroCurrencyRate never inverts')
  assert.match(helper, /documentAmount\.div\(/, 'the read direction divides by Xero\'s rate')
})
