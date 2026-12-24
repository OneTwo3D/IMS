import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { AccountingSyncType } from '@/app/generated/prisma/client'
import {
  XERO_OBLIGATION_SOURCES,
  xeroObligationAt,
  xeroProducerSeamVerdict,
  xeroResolveObligationAt,
  type ObligationParentReader,
} from '@/lib/domain/accounting/xero-producer-seam'
import { moneyPostDateFieldFor } from '@/lib/domain/accounting/ledger-settlement-evidence'
import { buildInventoryAdjustmentJournal } from '@/lib/domain/inventory/stock-adjustment-apply'
import { buildLandedCostCogsJournalPayload, buildLandedCostReclassJournalPayload } from '@/lib/domain/purchasing/landed-cost-service'
import { buildPurchaseInvoiceAccountingPayload } from '@/lib/domain/purchasing/purchase-invoice-edit'
import { buildSupplierCreditNoteSyncPayload } from '@/lib/domain/purchasing/supplier-credit-note'
import { buildShipmentCogsRevaluationSyncPayload } from '@/lib/cost-layers'
import { OUTBOUND_GRANT_ENV } from '@/lib/security/outbound-write-hold-constants'
import { PRODUCER_CUTOFF_ENV, PRODUCER_HOLD_ENFORCED_ENV } from '@/lib/security/producer-disposition-constants'
import { ACCOUNTING_SYNC_TYPE_EXCLUSIONS, WRITER_OWNERSHIP_MAP, type OwnershipRow } from '@/lib/security/writer-ownership-map'

/**
 * THE BUSINESS-EVENT TIME OF EVERY ACCOUNTING SYNC TYPE, PINNED.
 *
 * A type whose payload carries no readable date is SHADOW (`obligation_time_required`) at the live phase even with every grant set: the
 * safe direction, but a producer IMS owns from then on would silently never go live. So every type declares where its time comes from
 * (XERO_OBLIGATION_SOURCES), the declaration is checked against the ownership map, and the real payload of each producer is shown to
 * carry it.
 *
 * Named mutations (each shown red in the PR): a  a producer drops its `date`; b  a follow-up stops inheriting its parent's time;
 * c  the census forgets a type; d  date-only read as end of day instead of start.
 */

const ALL_TYPES = Object.values(AccountingSyncType) as string[]
const mapRowFor = (type: string): OwnershipRow | undefined =>
  (WRITER_OWNERSHIP_MAP as readonly OwnershipRow[]).find((row) => (row.accountingSyncTypes ?? []).includes(type))

test('CENSUS: every AccountingSyncType declares its obligation source, consistently with the ownership map; nothing stale is declared', () => {
  const declared = Object.keys(XERO_OBLIGATION_SOURCES)
  assert.deepEqual([...declared].sort(), [...ALL_TYPES].sort(), 'the table covers exactly the enum')
  for (const type of ALL_TYPES) {
    const source = XERO_OBLIGATION_SOURCES[type as AccountingSyncType]
    const excluded = Object.prototype.hasOwnProperty.call(ACCOUNTING_SYNC_TYPE_EXCLUSIONS, type)
    assert.equal(source.kind === 'excluded', excluded, `${type}: excluded iff it is in ACCOUNTING_SYNC_TYPE_EXCLUSIONS`)
    if (excluded) continue
    const row = mapRowFor(type)
    assert.ok(row, `${type} is in the ownership map`)
    if (source.kind === 'not-applicable') assert.equal(row!.obligationTime, 'not-applicable', `${type}: declared not-applicable but the map requires a time`)
    else assert.equal(row!.obligationTime, 'required', `${type}: declared ${source.kind} but the map says ${row!.obligationTime}`)
  }
  assert.deepEqual(Object.entries(XERO_OBLIGATION_SOURCES).filter(([, s]) => s.kind === 'dead').map(([t]) => t), ['STOCK_ALLOCATION'])
  assert.deepEqual(Object.entries(XERO_OBLIGATION_SOURCES).filter(([, s]) => s.kind === 'parent').map(([t]) => t).sort(), ['BILL_ATTACHMENT', 'WC_INVOICE_NOTE'])
  // Every declared chain is short, ends at a dated payload-sourced ancestor and only passes through types that are not themselves dated writes.
  for (const [type, source] of Object.entries(XERO_OBLIGATION_SOURCES)) {
    if (source.kind !== 'parent') continue
    assert.ok(source.via.length >= 1 && source.via.length <= 3, `${type}: chain depth is bounded`)
    source.via.forEach((hop, index) => {
      assert.ok(hop.length > 0, `${type}: hop ${index} names a type`)
      for (const hopType of hop) {
        assert.ok(ALL_TYPES.includes(hopType), `${type}: ${hopType} is a sync type`)
        const hopSource = XERO_OBLIGATION_SOURCES[hopType]
        if (index === source.via.length - 1) assert.equal(hopSource.kind, 'payload', `${type}: the last hop ${hopType} is a dated ancestor`)
        else assert.equal(hopSource.kind, 'excluded', `${type}: intermediate hop ${hopType} is a non-write row`)
      }
    })
  }
  assert.deepEqual(XERO_OBLIGATION_SOURCES.WC_INVOICE_NOTE, { kind: 'parent', via: [['INVOICE_PDF'], ['SALES_INVOICE', 'SALES_INVOICE_UPDATE']] })
  assert.deepEqual(XERO_OBLIGATION_SOURCES.BILL_ATTACHMENT, { kind: 'parent', via: [['PURCHASE_INVOICE', 'PURCHASE_INVOICE_UPDATE']] })
})

test('the types Xeroom owns in every phase never go LIVE, so their obligation source cannot gate a posting', () => {
  for (const type of ['SALES_INVOICE', 'SALES_INVOICE_UPDATE', 'SALES_INVOICE_DELETE', 'CREDIT_NOTE']) {
    const row = mapRowFor(type)!
    assert.notEqual(row.owners.P2, 'IMS', type)
  }
})

const DAY = '2026-06-02'
const OBLIGATION_FIELDS = ['date', 'paymentDate'] as const

function fieldOf(type: string): string {
  const source = XERO_OBLIGATION_SOURCES[type as AccountingSyncType]
  assert.equal(source.kind, 'payload', type)
  return (source as { kind: 'payload'; field: string }).field
}

test('REAL BUILDERS: the payload each exported producer builds carries the declared date field, read back by xeroObligationAt', () => {
  const day = (type: string, payload: unknown) => {
    const field = fieldOf(type)
    const record = payload as Record<string, unknown>
    assert.equal(typeof record[field], 'string', `${type}: payload has ${field}`)
    assert.ok(xeroObligationAt(payload, field as 'date' | 'paymentDate'), `${type}: xeroObligationAt reads the declared field`)
  }
  const bill = buildPurchaseInvoiceAccountingPayload({ poReference: 'PO-1', contactName: 'S', date: DAY, currency: 'GBP', fxRateToBase: 1, lines: [] })
  day('PURCHASE_INVOICE', bill)
  day('PURCHASE_INVOICE_UPDATE', bill)
  assert.equal(xeroObligationAt(bill, 'date')?.toISOString(), `${DAY}T00:00:00.000Z`)
  day('PURCHASE_CREDIT_NOTE', buildSupplierCreditNoteSyncPayload({
    creditNoteId: 'cn-1', creditNoteNumber: 'CN-1', reference: null, reason: null, supplierName: 'S', supplierId: 's-1', currency: 'GBP', fxRateToBase: 1,
    amountForeign: 5, transitAccount: '600', taxType: 'NONE', date: DAY,
  }))
  const reval = buildShipmentCogsRevaluationSyncPayload({ shipmentId: 'sh-1', costLayerId: 'cl-1', inventoryAccount: '630', cogsAccount: '310', oldCogsBase: 4, newCogsBase: 6 })
  assert.ok(reval)
  day('COGS_REVERSAL', reval)
  day('INVENTORY_ADJUSTMENT', buildInventoryAdjustmentJournal({
    reasonAccountCode: '300', inventoryAccountCode: '630', productSku: 'SKU', productName: 'P', warehouseCode: 'W', warehouseName: 'W', qty: 1, totalValueBase: 5,
  } as Parameters<typeof buildInventoryAdjustmentJournal>[0]))
  day('STOCK_IN_TRANSIT', buildLandedCostReclassJournalPayload({ primaryPoRef: 'PO-1', absDelta: 5, isIncrease: true, inventoryAccount: '630', transitAccount: '840' }))
  day('COGS_JOURNAL', buildLandedCostCogsJournalPayload({ primaryPoRef: 'PO-1', absDelta: 5, isIncrease: false, cogsAccount: '310', offsetAccount: '840' }))
  // The decrease branches keep the date too (the payload is one literal, but pin both directions).
  assert.ok(xeroObligationAt(buildLandedCostReclassJournalPayload({ primaryPoRef: 'PO-1', absDelta: 5, isIncrease: false, inventoryAccount: '630', transitAccount: '840' }), 'date'))
})

/**
 * Producers that build their payload inline. The literal is pinned in place: the declared field must sit in the payload object that is enqueued
 * under that type. (Extracting every one of them would be a money-path refactor for a date key.)
 */
const INLINE_SITES: Array<{ types: string[]; file: string; pattern: RegExp }> = [
  { types: ['STOCK_RECEIPT'], file: 'app/actions/purchase-orders.ts', pattern: /date: businessDateYmd\(new Date\(\)\),\n\s*reference: `Receipt: \$\{po\.reference\}`/ },
  { types: ['STOCK_RECEIPT'], file: 'lib/connectors/mintsoft/sync/stock-sync.ts', pattern: /date: businessDateYmd\(now\),\n\s*reference: `Receipt: \$\{purchaseCost\.poReference\}`/ },
  { types: ['STOCK_RECEIPT'], file: 'lib/connectors/mintsoft/sync/booked-in-service.ts', pattern: /date: businessDateYmd\(now\),\n\s*reference: `Receipt: \$\{po\.reference\}`/ },
  { types: ['STOCK_RECEIPT'], file: 'lib/domain/sales/return-expectation-receipt.ts', pattern: /date: businessDateYmd\(params\.arrivedAt\),\n\s*reference: `Return received: \$\{params\.expectation\.reference\}`/ },
  { types: ['INVENTORY_ADJUSTMENT'], file: 'lib/domain/sales/return-expectation-writeoff-journal.ts', pattern: /date: params\.journalDate,\n\s*reference: `Return written off: \$\{params\.expectation\.reference\}`/ },
  { types: ['INVENTORY_ADJUSTMENT'], file: 'lib/domain/purchasing/purchase-return.ts', pattern: /date: businessDateYmd\(new Date\(\)\),\n\s*reference: returnRef,/ },
  { types: ['BILL_PAYMENT'], file: 'app/actions/purchase-orders.ts', pattern: /paymentDate: input\.paymentDate,/ },
  { types: ['INVOICE_PAYMENT'], file: 'lib/domain/accounting/invoice-payment-enqueue.ts', pattern: /paymentDate: businessDateYmd\(params\.paidAt\),/ },
  { types: ['PURCHASE_CREDIT_NOTE_ALLOCATION'], file: 'lib/connectors/xero/sync-processor.ts', pattern: /date: \(payload\.date as string \| undefined\)\?\.slice\(0, 10\)/ },
  { types: ['CREDIT_NOTE_ALLOCATION'], file: 'lib/connectors/xero/sync-processor.ts', pattern: /date: \(opts\.date \?\? ''\)\.slice\(0, 10\) \|\| businessDateYmd\(facts\.refund\.createdAt\),/ },
  { types: ['ALLOCATION_REVERSAL'], file: 'lib/domain/sales/allocation-service.ts', pattern: /date: businessDateYmd\(new Date\(\)\),\n\s*reference: `Allocation reversal: \$\{orderRef\}`/ },
  { types: ['MANUFACTURING_JOURNAL'], file: 'app/actions/manufacturing.ts', pattern: /date: businessDateYmd\(now\),\n\s*reference,/ },
  { types: ['MANUFACTURING_RECLASS'], file: 'app/actions/manufacturing.ts', pattern: /date: reclassDate,\n\s*reference: `MFG-RECLASS: \$\{po\.reference\}`/ },
  { types: ['PURCHASE_FX_VARIANCE'], file: 'lib/domain/purchasing/purchase-bill-fx.ts', pattern: /date: journalDay,\n\s*reference: `FX: \$\{po\.reference\}`/ },
  { types: ['COGS_REVERSAL'], file: 'lib/domain/sales/refund-service.ts', pattern: /date: cogsReversalJournalDate,/ },
  { types: ['UNEARNED_REV_REVERSAL'], file: 'lib/domain/sales/refund-service.ts', pattern: /date: businessDateYmd\(new Date\(\)\),\n\s*reference: hasUnearnedReversal/ },
  { types: ['DAILY_BATCH_INVENTORY_RECONCILIATION'], file: 'lib/connectors/xero/daily-sync.ts', pattern: /date: journal\.date,\n\s*reference: `Inventory reconciliation/ },
  { types: ['DAILY_BATCH_COGS_RECONCILIATION'], file: 'lib/connectors/xero/daily-sync.ts', pattern: /date: journal\.date,\n\s*reference: `COGS reconciliation/ },
  { types: ['DAILY_BATCH_TRANSIT_RECONCILIATION'], file: 'lib/connectors/xero/daily-sync.ts', pattern: /date: journal\.date,\n\s*reference: `Transit reconciliation/ },
  { types: ['DAILY_BATCH_GRIR_RECLASS'], file: 'lib/connectors/xero/daily-sync.ts', pattern: /date: group\.date,\n\s*reference: `GR\/IR reclass/ },
  { types: ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B'], file: 'lib/connectors/xero/daily-sync.ts', pattern: /date: (?:plan\.)?group\.date,/ },
]

test('INLINE PRODUCERS: the declared date field sits in the payload each producer enqueues, and every declared payload type is covered by a builder test or a pinned site', () => {
  const covered = new Set<string>([
    'PURCHASE_INVOICE', 'PURCHASE_INVOICE_UPDATE', 'PURCHASE_CREDIT_NOTE', 'COGS_REVERSAL', 'INVENTORY_ADJUSTMENT', 'STOCK_IN_TRANSIT', 'COGS_JOURNAL',
    // Xeroom-owned in every phase (never LIVE): their date cannot gate a posting, see the test above.
    'SALES_INVOICE', 'SALES_INVOICE_UPDATE', 'CREDIT_NOTE', 'CREDIT_NOTE_VOID',
    // o3d-ngmt.21: the delete's payload carries the document's own date (pinned in tests/accounting/xero-document-delete.test.ts).
    'SALES_INVOICE_DELETE', 'PURCHASE_INVOICE_DELETE',
  ])
  for (const site of INLINE_SITES) {
    const text = readFileSync(path.join(process.cwd(), site.file), 'utf8')
    assert.match(text, site.pattern, `${site.file} must still build the payload for ${site.types.join(', ')} with its date`)
    for (const type of site.types) covered.add(type)
  }
  const needed = ALL_TYPES.filter((type) => XERO_OBLIGATION_SOURCES[type as AccountingSyncType].kind === 'payload')
  assert.deepEqual(needed.filter((type) => !covered.has(type)), [], 'every payload-sourced type is pinned by a builder test or an inline site')
})

const TENANT = '4f7f0c6e-1111-4222-8333-944455556666'
const SHOP = 'https://shop.example.test'
const LIVE_FROM = '2026-01-01T00:00:00Z'
const XERO_ENV = { [PRODUCER_HOLD_ENFORCED_ENV]: 'xero', [OUTBOUND_GRANT_ENV.xero]: TENANT, [PRODUCER_CUTOFF_ENV.xero]: LIVE_FROM }
const WOO_ENV = { [PRODUCER_HOLD_ENFORCED_ENV]: 'woocommerce', [OUTBOUND_GRANT_ENV.woocommerce]: SHOP, [PRODUCER_CUTOFF_ENV.woocommerce]: LIVE_FROM, [PRODUCER_CUTOFF_ENV.mintsoft]: LIVE_FROM, [PRODUCER_CUTOFF_ENV.xero]: LIVE_FROM }
const NOW = new Date('2026-06-01T12:00:00Z')

type FakeRow = { type: string; payload: unknown; connector?: string; referenceType?: string; referenceId?: string }
/** The document every follow-up in these tests is raised for. */
const DOC = { connector: 'xero', referenceType: 'SalesOrder', referenceId: 'order-1' }

function readerOf(rows: Record<string, FakeRow>): { client: ObligationParentReader; reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    client: { accountingSyncLog: { findUnique: async ({ where }) => { reads.push(where.id); return where.id in rows ? { ...DOC, ...rows[where.id]! } : null } } },
  }
}

test('VERDICT PER DECLARED KIND under a granted, enforced destination: after the cut-off LIVE, before it SHADOW, no date SHADOW obligation_time_required', () => {
  for (const type of ALL_TYPES) {
    const source = XERO_OBLIGATION_SOURCES[type as AccountingSyncType]
    if (source.kind !== 'payload') continue
    const row = mapRowFor(type)!
    const verdict = (date: string | undefined) => xeroProducerSeamVerdict({
      connector: 'xero', type, payload: date === undefined ? { amount: 1 } : { [source.field]: date }, env: XERO_ENV, now: NOW,
    })
    const none = verdict(undefined)
    assert.ok(none.kind === 'shadow', type)
    if (row.owners.P2 !== 'IMS') {
      assert.equal(none.decision.reason, 'not_ims_owned', type)
      continue
    }
    assert.equal(none.decision.reason, 'obligation_time_required', type)
    assert.equal(verdict('2026-05-30').kind, 'live', type)
    const early = verdict('2025-12-31')
    assert.ok(early.kind === 'shadow' && early.decision.reason === 'obligation_before_cutoff', type)
  }
})

test('FOLLOW-UPS INHERIT THE DATED ANCESTOR through their declared chain; a broken chain shadows even when the follow-up payload carries a post-cutoff date of its own', async () => {
  const DATED = '2026-05-30'
  const cases: Array<{ type: 'BILL_ATTACHMENT' | 'WC_INVOICE_NOTE'; env: Record<string, string>; chain: (date: string | undefined) => Record<string, FakeRow>; start: string; wrongTypeChain: Record<string, FakeRow> }> = [
    {
      type: 'WC_INVOICE_NOTE', env: WOO_ENV, start: 'pdf-1',
      chain: (date) => ({ 'pdf-1': { type: 'INVOICE_PDF', payload: { sourceEntryId: 'inv-1', accountingInvoiceId: 'x' } }, 'inv-1': { type: 'SALES_INVOICE', payload: date === undefined ? {} : { date } } }),
      wrongTypeChain: { 'pdf-1': { type: 'INVOICE_PDF', payload: { sourceEntryId: 'inv-1' } }, 'inv-1': { type: 'STOCK_RECEIPT', payload: { date: DATED } } },
    },
    {
      type: 'BILL_ATTACHMENT', env: XERO_ENV, start: 'bill-1',
      chain: (date) => ({ 'bill-1': { type: 'PURCHASE_INVOICE', payload: date === undefined ? {} : { date } } }),
      wrongTypeChain: { 'bill-1': { type: 'COGS_JOURNAL', payload: { date: DATED } } },
    },
  ]
  for (const c of cases) {
    // The follow-up's OWN payload names its source and also carries a date after the cut-off: it must never be what decides.
    const payload = { sourceEntryId: c.start, accountingInvoiceId: 'x', date: '2026-05-31', paymentDate: '2026-05-31', invoiceDate: '2026-05-31' }
    const decide = async (rows: Record<string, FakeRow>, p: unknown = payload) => {
      const { client, reads } = readerOf(rows)
      const obligationAt = await xeroResolveObligationAt(client, { type: c.type, payload: p, env: c.env, ...DOC })
      return { verdict: xeroProducerSeamVerdict({ connector: 'xero', type: c.type, payload: p, obligationAt, env: c.env, now: NOW }), reads, obligationAt }
    }
    const live = await decide(c.chain(DATED))
    assert.equal(live.verdict.kind, 'live', `${c.type}: dated ancestor after the cut-off`)
    assert.equal(live.obligationAt?.toISOString(), `${DATED}T00:00:00.000Z`, `${c.type}: it is the ANCESTOR's date, not the follow-up's own`)
    assert.ok(live.reads.length >= 1 && live.reads.length <= 2, `${c.type}: bounded reads ${live.reads}`)
    const early = await decide(c.chain('2025-12-31'))
    assert.ok(early.verdict.kind === 'shadow' && early.verdict.decision.reason === 'obligation_before_cutoff', `${c.type}: ancestor before the cut-off beats the follow-up's own later date`)
    const compacted = await decide(c.chain(undefined))
    assert.ok(compacted.verdict.kind === 'shadow' && compacted.verdict.decision.reason === 'obligation_time_required', `${c.type}: compacted ancestor`)
    const gone = await decide({})
    assert.ok(gone.verdict.kind === 'shadow' && gone.verdict.decision.reason === 'obligation_time_required', `${c.type}: source row missing`)
    const wrongType = await decide(c.wrongTypeChain)
    assert.ok(wrongType.verdict.kind === 'shadow' && wrongType.verdict.decision.reason === 'obligation_time_required', `${c.type}: an unexpected type in the chain is a broken link`)
    const noLink = await decide(c.chain(DATED), { accountingInvoiceId: 'x', date: '2026-05-31' })
    assert.ok(noLink.verdict.kind === 'shadow' && noLink.verdict.decision.reason === 'obligation_time_required', `${c.type}: no sourceEntryId, own date ignored`)
  }
  // The verdict itself never falls back to the follow-up's own payload date when no resolved value is handed over (MUTATION: `obligationAt ?? payload` => LIVE => red).
  const unresolved = xeroProducerSeamVerdict({ connector: 'xero', type: 'BILL_ATTACHMENT', payload: { date: '2026-05-31', sourceEntryId: 'bill-1' }, env: XERO_ENV, now: NOW })
  assert.ok(unresolved.kind === 'shadow' && unresolved.decision.reason === 'obligation_time_required')
  // A cycle or a self-reference is a broken link.
  const cyc = readerOf({ 'a': { type: 'INVOICE_PDF', payload: { sourceEntryId: 'a' } } })
  assert.equal(await xeroResolveObligationAt(cyc.client, { type: 'WC_INVOICE_NOTE', payload: { sourceEntryId: 'a' }, env: WOO_ENV, ...DOC }), undefined)
  assert.deepEqual(cyc.reads, ['a'], 'a self-referencing row is read once, never looped')
  // No parent named, or a client that cannot read: no obligation, never a guess.
  assert.equal(await xeroResolveObligationAt({}, { type: 'BILL_ATTACHMENT', payload: { sourceEntryId: 'bill-1' }, env: XERO_ENV, ...DOC }), undefined)
  assert.equal(await xeroResolveObligationAt(readerOf({ 'bill-1': { type: 'PURCHASE_INVOICE', payload: { date: DATED } } }).client, { type: 'BILL_ATTACHMENT', payload: [{ sourceEntryId: 'bill-1' }], env: XERO_ENV, ...DOC }), undefined)
})

test('SWITCH OFF IS BYTE-IDENTICAL: with the hold not enforced the parent is never read and the verdict is legacy', async () => {
  const { client, reads } = readerOf({ 'parent-1': { type: 'PURCHASE_INVOICE', payload: { date: '2026-05-30' } } })
  for (const type of ['BILL_ATTACHMENT', 'WC_INVOICE_NOTE']) {
    const obligationAt = await xeroResolveObligationAt(client, { type, payload: { sourceEntryId: 'parent-1' }, env: {}, ...DOC })
    assert.equal(obligationAt, undefined)
    assert.deepEqual(xeroProducerSeamVerdict({ connector: 'xero', type, payload: { sourceEntryId: 'parent-1' }, obligationAt, env: {}, now: NOW }), { kind: 'legacy' })
  }
  assert.deepEqual(reads, [], 'no query when the hold is off')
  // A non-follow-up type is read from its payload without touching the client.
  assert.equal((await xeroResolveObligationAt(client, { type: 'PURCHASE_INVOICE', payload: { date: '2026-05-30' }, env: XERO_ENV, ...DOC }))?.toISOString(), '2026-05-30T00:00:00.000Z')
  assert.deepEqual(reads, [])
})

test('A DATE-ONLY OBLIGATION READS AS 00:00Z: with a mid-day live-from instant, work dated that same day is SHADOW (documented; set live-from to 00:00Z of the switch day)', () => {
  const midDay = { ...XERO_ENV, [PRODUCER_CUTOFF_ENV.xero]: '2026-06-02T10:00:00Z' }
  const now = new Date('2026-06-02T15:00:00Z')
  const sameDay = xeroProducerSeamVerdict({ connector: 'xero', type: 'PURCHASE_INVOICE', payload: { date: '2026-06-02' }, env: midDay, now })
  // MUTATION d: date-only read as end of day => LIVE => red.
  assert.ok(sameDay.kind === 'shadow' && sameDay.decision.reason === 'obligation_before_cutoff', 'same-day date-only work is before a mid-day instant')
  const withTime = xeroProducerSeamVerdict({ connector: 'xero', type: 'PURCHASE_INVOICE', payload: { date: '2026-06-02T11:30:00Z' }, env: midDay, now })
  assert.equal(withTime.kind, 'live', 'a full instant after the cut-off is live')
  const midnight = { ...XERO_ENV, [PRODUCER_CUTOFF_ENV.xero]: '2026-06-02T00:00:00Z' }
  assert.equal(xeroProducerSeamVerdict({ connector: 'xero', type: 'PURCHASE_INVOICE', payload: { date: '2026-06-02' }, env: midnight, now }).kind, 'live', 'with live-from at 00:00Z the same-day work is live')
  assert.ok(xeroProducerSeamVerdict({ connector: 'xero', type: 'PURCHASE_INVOICE', payload: { date: '2026-06-01' }, env: midnight, now }).kind === 'shadow', 'the day before is still the earlier writer\'s')
})


/**
 * THE DECLARED FIELD IS THE ONLY FIELD. A payload carrying several dates is judged by the one the type's posting path sends as the Xero document
 * date; another date, on either side of the cut-off, never decides, and a missing declared field is not made up from another.
 */
test('CONFLICTING DATE FIELDS across the cut-off: every payload-sourced type is judged by its declared field alone', () => {
  const BEFORE = '2025-12-31'
  const AFTER = '2026-05-30'
  const others = (field: string) => OBLIGATION_FIELDS.filter((f) => f !== field)
  for (const type of ALL_TYPES) {
    const source = XERO_OBLIGATION_SOURCES[type as AccountingSyncType]
    if (source.kind !== 'payload') continue
    const row = mapRowFor(type)!
    if (row.owners.P2 !== 'IMS') continue
    const ask = (payload: Record<string, unknown>) => xeroProducerSeamVerdict({ connector: 'xero', type, payload, env: XERO_ENV, now: NOW })
    const conflictingEarly = ask({ [source.field]: BEFORE, ...Object.fromEntries(others(source.field).map((f) => [f, AFTER])) })
    assert.ok(conflictingEarly.kind === 'shadow' && conflictingEarly.decision.reason === 'obligation_before_cutoff', `${type}: declared ${source.field} before the cut-off beats other later dates`)
    const conflictingLate = ask({ [source.field]: AFTER, ...Object.fromEntries(others(source.field).map((f) => [f, BEFORE])) })
    assert.equal(conflictingLate.kind, 'live', `${type}: declared ${source.field} after the cut-off is not dragged back by other earlier dates`)
    const missing = ask(Object.fromEntries(others(source.field).map((f) => [f, AFTER])))
    assert.ok(missing.kind === 'shadow' && missing.decision.reason === 'obligation_time_required', `${type}: a missing ${source.field} is not made up from another date`)
    const unreadable = ask({ [source.field]: 'soon', ...Object.fromEntries(others(source.field).map((f) => [f, AFTER])) })
    assert.ok(unreadable.kind === 'shadow' && unreadable.decision.reason === 'obligation_time_required', `${type}: an unreadable ${source.field} does not fall through`)
  }
})

test('THE THREE MONEY-POST TYPES: the declared field is the one the posting path dates the Xero payment or allocation from (ledger-settlement-evidence MONEY_POST_DATE_FIELD)', () => {
  for (const type of ['INVOICE_PAYMENT', 'BILL_PAYMENT', 'PURCHASE_CREDIT_NOTE_ALLOCATION', 'CREDIT_NOTE_ALLOCATION']) {
    const source = XERO_OBLIGATION_SOURCES[type as AccountingSyncType]
    assert.equal(source.kind, 'payload', type)
    assert.equal((source as { field: string }).field, moneyPostDateFieldFor(type), `${type}: declared field equals the posting path's date field`)
  }
  // The allocation is the one whose conflict matters: dated from `date`, never `paymentDate`.
  const ask = (payload: Record<string, unknown>) => xeroProducerSeamVerdict({ connector: 'xero', type: 'PURCHASE_CREDIT_NOTE_ALLOCATION', payload, env: XERO_ENV, now: NOW })
  const early = ask({ date: '2025-12-31', paymentDate: '2026-05-30' })
  assert.ok(early.kind === 'shadow' && early.decision.reason === 'obligation_before_cutoff')
})

test('A HOP MUST BE THE SAME DOCUMENT: a parent of the right type from another reference or another connector is a broken link (shadow), whatever date it carries', async () => {
  const DATED = '2026-05-30'
  const note = { sourceEntryId: 'pdf-1', date: '2026-05-31' }
  const chain = (overrides: { pdf?: Partial<FakeRow>; invoice?: Partial<FakeRow> }): Record<string, FakeRow> => ({
    'pdf-1': { type: 'INVOICE_PDF', payload: { sourceEntryId: 'inv-1' }, ...overrides.pdf },
    'inv-1': { type: 'SALES_INVOICE', payload: { date: DATED }, ...overrides.invoice },
  })
  const verdictFor = async (rows: Record<string, FakeRow>) => {
    const { client } = readerOf(rows)
    const obligationAt = await xeroResolveObligationAt(client, { type: 'WC_INVOICE_NOTE', payload: note, env: WOO_ENV, ...DOC })
    return xeroProducerSeamVerdict({ connector: 'xero', type: 'WC_INVOICE_NOTE', payload: note, obligationAt, env: WOO_ENV, now: NOW })
  }
  assert.equal((await verdictFor(chain({}))).kind, 'live', 'PRECONDITION: the same document, same connector is live')
  for (const [label, rows] of [
    ['first hop, other reference', chain({ pdf: { referenceId: 'order-2' } })],
    ['last hop, other reference', chain({ invoice: { referenceId: 'order-2' } })],
    ['first hop, other reference type', chain({ pdf: { referenceType: 'PurchaseOrder' } })],
    ['last hop, other reference type', chain({ invoice: { referenceType: 'PurchaseOrder' } })],
    ['first hop, other connector', chain({ pdf: { connector: 'retired-ledger' } })],
    ['last hop, other connector', chain({ invoice: { connector: 'retired-ledger' } })],
  ] as const) {
    const verdict = await verdictFor(rows)
    assert.ok(verdict.kind === 'shadow' && verdict.decision.reason === 'obligation_time_required', label)
  }
  // The bill attachment: a purchase invoice of ANOTHER document is not its parent.
  const attachment = { sourceEntryId: 'bill-1' }
  const bill = readerOf({ 'bill-1': { type: 'PURCHASE_INVOICE', payload: { date: DATED }, referenceType: 'PurchaseInvoice', referenceId: 'pi-2' } })
  assert.equal(await xeroResolveObligationAt(bill.client, { type: 'BILL_ATTACHMENT', payload: attachment, env: XERO_ENV, connector: 'xero', referenceType: 'PurchaseInvoice', referenceId: 'pi-1' }), undefined)
  const same = readerOf({ 'bill-1': { type: 'PURCHASE_INVOICE', payload: { date: DATED }, referenceType: 'PurchaseInvoice', referenceId: 'pi-1' } })
  assert.equal((await xeroResolveObligationAt(same.client, { type: 'BILL_ATTACHMENT', payload: attachment, env: XERO_ENV, connector: 'xero', referenceType: 'PurchaseInvoice', referenceId: 'pi-1' }))?.toISOString(), `${DATED}T00:00:00.000Z`)
})

/**
 * THE FIELD EACH PAYLOAD-SOURCED TYPE DECLARES, WRITTEN OUT INDEPENDENTLY OF THE DECLARATION. It is what the posting path sends as the Xero document date
 * (citations in lib/domain/accounting/xero-producer-seam.ts above XeroObligationSource), so a declaration edited to the wrong field is red here even though
 * every other test reads the declaration it is judging.
 */
const POSTING_PATH_FIELD: Record<string, 'date' | 'paymentDate'> = {
  PURCHASE_INVOICE: 'date', PURCHASE_INVOICE_UPDATE: 'date', COGS_JOURNAL: 'date', INVENTORY_ADJUSTMENT: 'date', SALES_INVOICE: 'date', SALES_INVOICE_UPDATE: 'date', SALES_INVOICE_DELETE: 'date', PURCHASE_INVOICE_DELETE: 'date',
  INVOICE_PAYMENT: 'paymentDate', CREDIT_NOTE: 'date', CREDIT_NOTE_VOID: 'date', PURCHASE_CREDIT_NOTE: 'date', PURCHASE_CREDIT_NOTE_ALLOCATION: 'date', CREDIT_NOTE_ALLOCATION: 'date', STOCK_IN_TRANSIT: 'date',
  STOCK_RECEIPT: 'date', COGS_REVERSAL: 'date', DAILY_BATCH_REVENUE_DEFERRAL: 'date', DAILY_BATCH_INVENTORY_ALLOC: 'date', DAILY_BATCH_GROUP_B: 'date',
  DAILY_BATCH_INVENTORY_RECONCILIATION: 'date', DAILY_BATCH_COGS_RECONCILIATION: 'date', DAILY_BATCH_TRANSIT_RECONCILIATION: 'date', DAILY_BATCH_GRIR_RECLASS: 'date', UNEARNED_REV_REVERSAL: 'date',
  ALLOCATION_REVERSAL: 'date', BILL_PAYMENT: 'paymentDate', MANUFACTURING_JOURNAL: 'date', MANUFACTURING_RECLASS: 'date', PURCHASE_FX_VARIANCE: 'date',
}

test('EVERY PAYLOAD-SOURCED TYPE declares the field its posting path dates the Xero document from', () => {
  const declared = ALL_TYPES.filter((type) => XERO_OBLIGATION_SOURCES[type as AccountingSyncType].kind === 'payload')
  assert.deepEqual([...declared].sort(), Object.keys(POSTING_PATH_FIELD).sort(), 'the independent table covers exactly the payload-sourced types')
  for (const type of declared) assert.equal(fieldOf(type), POSTING_PATH_FIELD[type], type)
})

/**
 * #1130 review LOW-2: A RE-DATED SETTLEMENT KEEPS ITS DOCUMENT'S OBLIGATION. A refund payment moved to its cash-out day (o3d-l9gej) carries the credit note's
 * own date in `creditNoteDate`; that is its business event (creditNoteDate ?? date), so a credit note raised before the cut-off and paid out after it stays on
 * the before side. Present but unreadable does not fall through to `date`. Only CREDIT_NOTE_ALLOCATION declares such a field.
 */
test('CREDIT_NOTE_ALLOCATION: the obligation is creditNoteDate when the payload carries it, else date', async () => {
  // Xeroom owns the settlement at P2, so the verdict alone cannot show the date; the resolved obligation time is what the decision is asked with.
  const at = (payload: Record<string, unknown>) => xeroResolveObligationAt({} as ObligationParentReader, {
    type: 'CREDIT_NOTE_ALLOCATION', payload, connector: 'xero', referenceType: 'SalesOrderRefund', referenceId: 'r1', env: XERO_ENV,
  }).then((d) => d?.toISOString())
  assert.equal(await at({ date: '2026-11-09', creditNoteDate: '2026-11-02' }), '2026-11-02T00:00:00.000Z', 'the credit note day decides, not the later cash-out day')
  assert.equal(await at({ date: '2026-11-09' }), '2026-11-09T00:00:00.000Z', 'no creditNoteDate: date, as before')
  assert.equal(await at({ date: '2026-11-09', creditNoteDate: 'soon' }), undefined, 'an unreadable creditNoteDate does not fall through')
  const declaring = ALL_TYPES.filter((type) => { const s = XERO_OBLIGATION_SOURCES[type as AccountingSyncType]; return s.kind === 'payload' && s.documentField !== undefined })
  assert.deepEqual(declaring, ['CREDIT_NOTE_ALLOCATION'])
})
