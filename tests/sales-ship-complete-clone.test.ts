import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CloneNotice } from '../components/sales/clone-notice.tsx'
import { noTrackingNotice, ShipParcelFields } from '../components/sales/ship-parcel-fields.tsx'
import { clonedLineAmounts, clonedShippingAmount, cloneRefusal, ERASED_ORDER_CLONE_REFUSAL, unsellableLineNote } from '../lib/domain/sales/clone-order.ts'
import { COMPLETED_NOTICE, COMPLETED_ORDERS_HREF, completeHint } from '../lib/domain/sales/complete-order-text.ts'
import { matchCarrier, orderTrackingEntries, parcelLabel, trackingNumbers } from '../lib/domain/sales/shipment-display.ts'
import { isSameOrderCustomer } from '@/lib/domain/sales/line-wording'

const DETAIL = readFileSync('app/(dashboard)/sales/[id]/so-detail-client.tsx', 'utf8')
const FORM = readFileSync('app/(dashboard)/sales/so-form.tsx', 'utf8')
const PAGE = readFileSync('app/(dashboard)/sales/page.tsx', 'utf8')
const ACTIONS = readFileSync('app/actions/sales.ts', 'utf8')
const HELP = readFileSync('help-docs/sales.md', 'utf8')

const CARRIERS = ['Royal Mail', 'DHL', 'DHL Express', 'FedEx', 'Collect+', 'Evri / Hermes']

test('the carrier is preselected only when exactly one configured carrier fits the shipping service', () => {
  assert.equal(matchCarrier('Royal Mail Tracked 48', CARRIERS), 'Royal Mail')
  assert.equal(matchCarrier('fedex international priority', CARRIERS), 'FedEx')
  assert.equal(matchCarrier('Hermes next day', CARRIERS), 'Evri / Hermes')
  assert.equal(matchCarrier('DHL', CARRIERS), 'DHL', 'a service that is a carrier name wins')
  assert.equal(matchCarrier('DHL Express Worldwide', CARRIERS), null, 'two carriers fit')
  assert.equal(matchCarrier('Royal Mail or FedEx', CARRIERS), null)
  assert.equal(matchCarrier('Collect in store', CARRIERS), null, 'not Collect+')
  assert.equal(matchCarrier('FedExpress', CARRIERS), null, 'whole words only')
  assert.equal(matchCarrier('Free shipping', CARRIERS), null)
  assert.equal(matchCarrier(null, CARRIERS), null)
  assert.equal(matchCarrier('', CARRIERS), null)
})

test('parcels are numbered and the header lists every tracking number once, each with its own carrier', () => {
  assert.equal(parcelLabel(0, 2), 'Parcel 1 of 2')
  assert.deepEqual(
    orderTrackingEntries(
      [{ trackingNumber: 'AAA', shippingService: 'DHL' }, { trackingNumber: null, shippingService: null }, { trackingNumber: 'BBB', shippingService: 'FedEx' }],
      'AAA, BBB, CCC', 'Royal Mail',
    ),
    [
      { trackingNumber: 'AAA', carrier: 'DHL', parcel: 'Parcel 1 of 3' },
      { trackingNumber: 'BBB', carrier: 'FedEx', parcel: 'Parcel 3 of 3' },
      { trackingNumber: 'CCC', carrier: 'Royal Mail', parcel: null },
    ],
  )
  // A field holding several numbers gives one entry, and so one link, per number, each with its parcel's carrier.
  assert.deepEqual(orderTrackingEntries([{ trackingNumber: 'A, B,A', shippingService: 'DHL' }, { trackingNumber: 'B', shippingService: 'FedEx' }], 'A, B', 'Royal Mail'), [
    { trackingNumber: 'A', carrier: 'DHL', parcel: 'Parcel 1 of 2' },
    { trackingNumber: 'B', carrier: 'DHL', parcel: 'Parcel 1 of 2' },
  ])
  assert.deepEqual(trackingNumbers(' A ,, B '), ['A', 'B'])
  assert.deepEqual(trackingNumbers(null), [])
  assert.match(DETAIL, /trackingNumbers\(s\.trackingNumber\)\.map\(/)
  assert.doesNotMatch(DETAIL, /getTrackingUrl\(s\.shippingService, s\.trackingNumber\)/)
  assert.deepEqual(orderTrackingEntries([], null, null), [])
  assert.match(DETAIL, /orderTrackingEntries\(shipments, so\.trackingNumber, so\.shippingService\)/)
  assert.match(DETAIL, /parcelLabel\(/)
})

const fields = (props: Partial<Parameters<typeof ShipParcelFields>[0]> = {}) => renderToStaticMarkup(createElement(ShipParcelFields, {
  editing: false, carriers: CARRIERS, carrier: 'DHL', onCarrierChange: () => {}, tracking: '', onTrackingChange: () => {}, savedTracking: null, onEnter: () => {}, ...props,
}))

test('the ship dialog labels its fields, shows the preselected carrier and says when a parcel has no tracking number', () => {
  const html = fields()
  assert.match(html, /<label[^>]*for="ship-carrier"/)
  assert.match(html, /<label[^>]*for="ship-tracking"/)
  assert.match(html, /<option value="DHL" selected="">/)
  assert.match(html, /role="status"[^>]*>.*recorded as shipped without one/)
  assert.doesNotMatch(fields({ tracking: 'AB1' }), /role="status"/)
  assert.equal(noTrackingNotice(false, '  ', 'OLD1'), 'The field is empty: the parcel keeps the tracking number it already has, OLD1.')
  assert.equal(noTrackingNotice(true, '', 'OLD1'), 'No tracking number: saving leaves this parcel without one.')
})

/** The input's own key handler, driven without a DOM. */
function pressEnter(value: string, extra: { repeat?: boolean; composing?: boolean; key?: string } = {}) {
  let confirmed = 0
  let prevented = false
  type Node = { props?: { id?: string; children?: unknown; onKeyDown?: (e: unknown) => void } }
  const find = (node: unknown): Node | null => {
    if (Array.isArray(node)) return node.map(find).find(Boolean) ?? null
    const element = node as Node | null
    if (!element?.props) return null
    return element.props.id === 'ship-tracking' ? element : find(element.props.children)
  }
  const input = find(ShipParcelFields({ editing: false, carriers: [], carrier: '', onCarrierChange: () => {}, tracking: value, onTrackingChange: () => {}, savedTracking: null, onEnter: () => { confirmed++ } }))
  input!.props!.onKeyDown!({ key: extra.key ?? 'Enter', repeat: extra.repeat ?? false, nativeEvent: { isComposing: extra.composing ?? false }, currentTarget: { value }, preventDefault: () => { prevented = true } })
  return { confirmed, prevented }
}

test('Enter in the tracking field confirms once, never with an empty field, a held key or a composition', () => {
  assert.deepEqual(pressEnter('JD0002'), { confirmed: 1, prevented: true })
  assert.deepEqual(pressEnter('   '), { confirmed: 0, prevented: true })
  assert.deepEqual(pressEnter('JD0002', { repeat: true }), { confirmed: 0, prevented: true })
  assert.equal(pressEnter('JD0002', { composing: true }).confirmed, 0)
  assert.equal(pressEnter('JD0002', { key: 'a' }).confirmed, 0)
})

test('the dialog focuses the tracking field and a second confirm is ignored while the first runs', () => {
  assert.match(DETAIL, /initialFocus=\{trackingRef\}/)
  assert.match(DETAIL, /if \(submittingRef\.current\) return\s*submittingRef\.current = true/)
  assert.match(DETAIL, /matchCarrier\(orderShippingService/)
})

test('Complete is explained where it is pressed and after it, with the way to the completed orders, and the help says the same', () => {
  assert.equal(COMPLETED_ORDERS_HREF, '/sales?status=COMPLETED')
  assert.doesNotMatch(completeHint(false), /Delivered/)
  assert.match(completeHint(true), /not marked Delivered by itself/)
  assert.match(DETAIL, /aria-describedby=\{a\.target === 'COMPLETED' \? 'complete-order-hint' : undefined\}/)
  assert.match(DETAIL, /\{completeHint\(deliveryTrackingEnabled\)\}/)
  assert.match(DETAIL, /\{COMPLETED_NOTICE\}[\s\S]{0,200}href=\{COMPLETED_ORDERS_HREF\}/)
  for (const sentence of [completeHint(true), COMPLETED_NOTICE]) assert.ok(HELP.includes(sentence), `help-docs/sales.md says: ${sentence}`)
})

const line = (productId: string | null, sku = 'A') => ({ productId, sku, description: 'x' })

test('orders the form cannot hold are refused in plain words, and lines that cannot be sold are named', () => {
  assert.equal(cloneRefusal({ lines: [line('p')] }), null)
  assert.equal(cloneRefusal({ erased: true, lines: [line('p')] }), ERASED_ORDER_CLONE_REFUSAL)
  assert.match(cloneRefusal({ lines: [] })!, /no lines/)
  assert.match(cloneRefusal({ lines: [line('p'), line(null, 'DUTY')] })!, /not products \(DUTY\)/)
  assert.equal(unsellableLineNote('ACTIVE'), null)
  assert.equal(unsellableLineNote(undefined), null)
  assert.match(unsellableLineNote('ARCHIVED')!, /is archived and cannot be sold/)
  assert.match(unsellableLineNote('DRAFT')!, /draft product/)
})

test('the copy notice says nothing is created until saved and warns about what needs a look', () => {
  const plain = renderToStaticMarkup(createElement(CloneNotice, { sourceReference: 'SO-1', sourceTotal: '£12.00', goneRateName: null, unlinkedCustomerName: null, unsellableSkus: [] }))
  assert.match(plain, /Copy of order .*SO-1.*£12\.00/)
  assert.match(plain, /Nothing is created or reserved until you save/)
  assert.doesNotMatch(plain, /role="alert"/)
  const warned = renderToStaticMarkup(createElement(CloneNotice, { sourceReference: 'SO-1', sourceTotal: '£12.00', goneRateName: 'Old 20', unlinkedCustomerName: 'Ann', unsellableSkus: ['X1'] }))
  assert.equal(warned.match(/role="alert"/g)?.length, 3)
})

test('Clone opens the pre-filled new order form and calls no server action; nothing of the old order travels', () => {
  const clone = DETAIL.slice(DETAIL.indexOf('function handleClone'), DETAIL.indexOf('function handleClone') + 400)
  assert.match(clone, /router\.push\(`\/sales\?cloneFrom=/)
  assert.doesNotMatch(clone, /startTransition|await/)
  assert.match(DETAIL, /hasPermission\(currentUserRole, 'sales\.create'\)/)
  assert.doesNotMatch(ACTIONS, /cloneSalesOrder/)
  assert.match(PAGE, /hasPermission\(role, 'sales\.create'\)/)
  // The references, notes and dates are taken from an EDITED order only (`order`), never from the source of a copy.
  assert.doesNotMatch(FORM, /cloneFrom\??\.(notes|internalNotes|expectedDelivery|externalOrderNumber|customerPo|trackingNumber|payments|quote)/)
  assert.doesNotMatch(FORM, /source\??\.(notes|internalNotes|expectedDelivery|externalOrderNumber|trackingNumber|quote)/)
})

test('a copy priced at another VAT rate keeps the net shipping and line prices of its source', () => {
  // £10 net, sold with VAT included at 20% (shown as £12): at 10% it must open as £11, not £12 (which would save as £10.91).
  assert.equal(clonedShippingAmount({ shippingForeign: 10, amountsIncludeVat: true }, 0.1), 11)
  assert.equal(clonedShippingAmount({ shippingForeign: 10, amountsIncludeVat: true }, 0), 10)
  assert.equal(clonedShippingAmount({ shippingForeign: 10, amountsIncludeVat: false }, 0.2), 10)
  assert.deepEqual(clonedLineAmounts({ unitPrice: 12, discountAmount: 0, discountStr: null }, 0.2, 0.1), { unitPrice: 11, discountAmount: 0, discountStr: null })
  assert.deepEqual(clonedLineAmounts({ unitPrice: 12, discountAmount: 2.4, discountStr: '2.40' }, 0.2, 0.1), { unitPrice: 11, discountAmount: 2.2, discountStr: null })
  assert.deepEqual(clonedLineAmounts({ unitPrice: 12, discountAmount: 1.2, discountStr: '10%' }, 0.2, 0), { unitPrice: 10, discountAmount: 1, discountStr: '10%' })
  const same = { unitPrice: 12, discountAmount: 1, discountStr: '1' }
  assert.equal(clonedLineAmounts(same, 0.2, 0.2), same)
  assert.match(FORM, /cloneFrom \? cloneShippingFromOrder\(cloneFrom, lines, taxRates/)
  assert.match(FORM, /cloning && order\.amountsIncludeVat && !giftCard\s*\? clonedLineAmounts\(/)
})

test('a clone counts as the same customer by link, or by unchanged name and e-mail when neither order is linked', () => {
  const typed = { customerId: null, customerName: 'Ada Example', customerEmail: 'ada@example.com' }
  assert.equal(isSameOrderCustomer({ ...typed, customerId: 'c1' }, { customerId: 'c1', customerName: 'Renamed' }), true)
  assert.equal(isSameOrderCustomer({ ...typed, customerId: 'c1' }, { ...typed, customerId: 'c2' }), false)
  assert.equal(isSameOrderCustomer({ ...typed, customerId: 'c1' }, { ...typed, customerId: '' }), false)
  assert.equal(isSameOrderCustomer(typed, { ...typed, customerId: 'c1' }), false)
  assert.equal(isSameOrderCustomer(typed, { customerId: '', customerName: ' ada example ', customerEmail: 'Ada@Example.com' }), true)
  assert.equal(isSameOrderCustomer(typed, { ...typed, customerName: 'Bob Example' }), false)
  assert.equal(isSameOrderCustomer(typed, { ...typed, customerEmail: 'bob@example.com' }), false)
  assert.equal(isSameOrderCustomer({ customerName: 'Ada', customerEmail: null }, { customerName: 'Ada' }), true)
})
