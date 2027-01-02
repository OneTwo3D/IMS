'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Search, X, Plus, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { createSalesOrder, updateSalesOrder, type SoDetail } from '@/app/actions/sales'
import { DEFAULT_QUOTE_VALIDITY_DAYS, addDaysYmd, ymdInZone } from '@/lib/domain/sales/sales-quote'
import { getOrderFormCustomer, type CustomerRow, type AddressData, type OrderFormCustomer } from '@/app/actions/customers'
import { CustomerCombobox } from '@/components/sales/customer-combobox'
import { CustomerFormDialog } from './contacts/customer-form-dialog'
import { orderFormVatDefault, vatPicksNoLongerHold } from '@/lib/tax/order-form-vat'
import type { PickerProduct } from '@/app/actions/product-picker'
import { useProductPickerSearch } from '@/components/inventory/use-product-picker-search'
import type { CurrencyRow } from '@/app/actions/currencies'
import type { TaxRateRow, UserOption } from '@/app/actions/settings'
import type { StockLevelEntry } from '@/lib/domain/inventory/stock-level-map'
import { ProductLink } from '@/components/inventory/product-link'
import { formatCountryDisplay, toIsoCountryCode } from '@/lib/countries'
import { formatMoney } from '@/lib/utils'
import { symbolPosition } from '@/lib/money-symbol'
import { pickTaxRate } from '@/lib/tax/pick-tax-rate'
import { findNoVatRate } from '@/lib/tax/gift-card-no-vat-rate'
import { salesDestinationCountryText } from '@/lib/tax/export-shipping-zero-rate'
import { editSelectedRateId, previewShippingRate, rescaleGrossAmount, shippingAmountRate, shippingRateDifferenceNote } from '@/lib/tax/manual-order-shipping-rate'
import { INCLUSIVE_PRICES_WITHOUT_ORDER_RATE_MESSAGE, inclusivePricesWithoutOrderRate } from '@/lib/domain/sales/sales-order-vat-basis'
import type { TaxCategory } from '@/app/generated/prisma/client'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { useFormFxRate } from '@/components/currencies/use-form-fx-rate'
import { FxRateInput, FxRateNotice } from '@/components/currencies/fx-rate-field'
import { SHOP_DESYNC_WARNING } from '@/lib/domain/sales/order-edit-affordance'
import { FX_RATE_CHANGED_FORM_MESSAGE, convertAnchored, convertDiscountAnchored, fxBlocksSubmit, isFxRateChangedError, usableRate, type MoneyAnchor } from '@/lib/currencies/form-fx-rate'
import { defaultWarehouseId as pickDefaultWarehouseId } from '@/lib/warehouse-default'
import { discountTextAmount, openedAfterConversion, readDiscountText, savedDiscountText, storedDiscountField, unreadableDiscountMessage, type OpenedDiscount } from '@/lib/domain/sales/discount-text'
import { ProductIdentity } from '@/components/inventory/product-identity'
import { OrderFormTotals, vatRowsOf } from '@/components/sales/order-form-totals'
import { OrderLineNotes } from '@/components/sales/order-line-notes'
import { CloneNotice } from '@/components/sales/clone-notice'
import { clonedLineAmounts, clonedShippingAmount, unsellableLineNote } from '@/lib/domain/sales/clone-order'
import { orderFormStockNote } from '@/lib/domain/sales/allocation-shortage'
import { taxPercentText, taxRateLabel } from '@/lib/tax/tax-rate-label'

type Warehouse = { id: string; code: string; name: string; isDefault?: boolean }

type Props = {
  /** The products already on the order being edited (their tax category seeds the lines). The product search itself runs on the server. */
  lineProducts?: PickerProduct[]
  warehouses: Warehouse[]
  /** The warehouses the allocator would use for this order (`getAllocatableWarehouseIds`). */
  allocatableWarehouseIds: string[]
  currencies: CurrencyRow[]
  taxRates: TaxRateRow[]
  customers: CustomerRow[]
  /** Stock and average cost for the products already on the order; products added through the search bring their own. */
  stockLevels: Record<string, Record<string, StockLevelEntry>>
  avgCogs: Record<string, number> | null
  users: UserOption[]
  currentUserName: string
  companyHomeCountry?: string | null
  /** Edit mode: the DRAFT order to pre-fill from; Save writes it through updateSalesOrder instead of creating a new order. */
  order?: SoDetail
  /** A new order only: the customer to start with (one of `customers`). */
  initialCustomerId?: string
  /** A new order only: the order to pre-fill from (Clone). Nothing is written until the form is saved. */
  cloneFrom?: SoDetail
  onClose: () => void
}

type LineItem = {
  key: string
  /** The saved order line this one continues (an edit), so the server keeps that row and its WooCommerce line item id. */
  orderLineId?: string
  productId: string
  sku: string
  name: string
  qty: number
  unitPrice: number
  discount: string
  /** An edit: what the discount field was filled with, and the stored text behind it. */
  openedDiscount?: OpenedDiscount
  productCategory: TaxCategory
  /** A gift card line that starts on the No VAT rate (never a shop order's line that already carries the shop's VAT). */
  giftCard: boolean
  taxRateId: string | null
  taxRateValue: number
  taxRateName: string | null
  taxRateWarning: string | null
  taxRateAutoResolved: boolean
}
type FeeLine = { key: string; description: string; amount: number }

type ResolvedRate = {
  taxRateId: string | null
  taxRateValue: number
  taxRateName: string | null
  warning: string | null
}

/** The order's default VAT rate as the form hands it to the picker (the server passes the same facts of the named rate). */
type FormOrderDefault = { id: string | null; name: string | null; rate: number; accountingTaxType: string | null; reverseCharge: boolean }

function formOrderDefault(rate: TaxRateRow | undefined): FormOrderDefault {
  return { id: rate?.id ?? null, name: rate?.name ?? null, rate: rate?.rate ?? 0, accountingTaxType: rate?.accountingTaxType ?? null, reverseCharge: rate?.reverseCharge ?? false }
}

/** The live preview of the server's VAT rate choice: the same picker, over the rates the page holds. The server re-resolves from the DB and is authoritative. */
function resolveRateClientSide(
  category: TaxCategory,
  destinationCountry: string | null,
  rates: TaxRateRow[],
  usedFor: 'SALES' | 'PURCHASE',
  orderDefault: FormOrderDefault,
  giftCard: boolean,
): ResolvedRate {
  const noVat = giftCard ? findNoVatRate(rates).rate : null
  if (noVat) return { taxRateId: noVat.id, taxRateValue: 0, taxRateName: noVat.name, warning: null }
  // Normalize free-text values ("United Kingdom", "UK") to ISO-2
  const resolved = pickTaxRate({
    productCategory: category,
    destinationCountry: toIsoCountryCode(destinationCountry) ?? destinationCountry,
    usedFor,
    // Active rows with their active components only, as the server reads them.
    rates: rates.filter((r) => r.active).map((r) => ({ ...r, components: r.components.filter((c) => c.active) })),
    orderDefault,
  })
  return { taxRateId: resolved.taxRateId, taxRateValue: resolved.taxRateValue, taxRateName: resolved.taxRateName, warning: resolved.warning }
}

/** "10%" → percentage, "5" → absolute value. Unreadable text previews as 0: the field says so and saving is refused (handleSubmit). */
function parseDiscount(input: string, lineTotal: number): number {
  return discountTextAmount(input, lineTotal) ?? 0
}

function makeKey() { return Math.random().toString(36).slice(2) }

function formatAddr(a: AddressData | null): string {
  if (!a) return ''
  return [a.line1, a.line2, a.city, a.postcode, formatCountryDisplay(a.country)].filter(Boolean).join(', ')
}

/** A manual order: not from a storefront (a hand-linked order was made by hand). Only there does shipping take the goods' rate when no VAT rate is chosen. */
function isManualOrder(order: SoDetail | undefined): boolean {
  return !order?.shopOrder
}

/** The shipping rate saving will decide on for these lines with no VAT rate chosen (lib/tax/manual-order-shipping-rate.ts, the same function the server calls). */
function shippingRateDecision(
  lines: ReadonlyArray<{ qty: number; unitPrice: number; discount: string; giftCard: boolean; taxRateId: string | null; taxRateValue: number }>,
  taxRates: TaxRateRow[],
  country: string | null,
  shippingAmount: number,
) {
  return previewShippingRate({
    shippingAmount,
    destinationCountry: toIsoCountryCode(country) ?? country,
    lines: lines.map((l) => {
      const gross = l.qty * l.unitPrice
      return { giftCard: l.giftCard && l.taxRateValue === 0, charged: gross - parseDiscount(l.discount, gross) > 0, taxRateId: l.taxRateId, rate: l.taxRateValue }
    }),
    rates: taxRates,
  })
}

/** The order VAT rate the products give (lib/tax/order-form-vat.ts), for the lines as the form holds them. */
function orderVatFor(lines: Parameters<typeof shippingRateDecision>[0], taxRates: TaxRateRow[], country: string | null) {
  return orderFormVatDefault({
    destinationCountry: toIsoCountryCode(country) ?? country,
    lines: lines.map((l) => {
      const gross = l.qty * l.unitPrice
      return { giftCard: l.giftCard && l.taxRateValue === 0, charged: gross - parseDiscount(l.discount, gross) > 0, taxRateId: l.taxRateId, rate: l.taxRateValue }
    }),
    rates: taxRates,
  })
}

/**
 * The form lines for a saved order, edited or (`cloning`) copied to a new one. A line whose stored rate is not what the resolver would pick today is kept as a manual override; the rest re-resolve as the order is edited.
 * A copy is a new, manual order: a rate that is no longer active is not carried, and a gift card line takes the No VAT rate (the price stays as typed).
 * Any other copied line whose rate differs from the one it was sold at keeps its net price.
 */
function editLinesFromOrder(order: SoDetail, products: PickerProduct[], taxRates: TaxRateRow[], homeCountry: string | null, cloning = false): LineItem[] {
  const selected = taxRates.find((t) => t.id === editSelectedRateId(order.taxRateName, taxRates))
  const orderDefault = formOrderDefault(selected)
  const country = salesDestinationCountryText(
    (order.shippingAddress as { country?: string | null } | null)?.country,
    (order.billingAddress as { country?: string | null } | null)?.country,
    homeCountry,
  )
  return order.lines.map((l) => {
    const product = products.find((p) => p.id === l.productId)
    const category: TaxCategory = product?.taxCategory ?? 'STANDARD'
    const giftCard = (l.giftCard ?? product?.giftCard) === true && !(!cloning && !isManualOrder(order) && l.taxForeign > 0)
    const resolved = resolveRateClientSide(category, country, taxRates, 'SALES', orderDefault, giftCard)
    // A line with no stored rate id sends none, so the server chooses its rate afresh: the form shows that choice, not the stored figure.
    const retired = cloning && !!l.taxRateId && !taxRates.some((t) => t.id === l.taxRateId && t.active)
    const unstored = !l.taxRateId || retired || (cloning && giftCard && findNoVatRate(taxRates).rate !== null)
    const auto = unstored || resolved.taxRateId === l.taxRateId
    // A line that names no rate row but carries VAT was sold at the order's rate.
    const stored = l.taxRatePercent ?? (cloning && l.taxForeign > 0 ? order.taxRatePercent ?? 0 : 0)
    // The rate the line has here: a copy is priced at the rate as it is now.
    const rate = unstored ? resolved.taxRateValue : cloning ? taxRates.find((t) => t.id === l.taxRateId)?.rate ?? stored : stored
    const amounts = cloning && order.amountsIncludeVat && !giftCard
      ? clonedLineAmounts({ unitPrice: l.unitPriceForeign, discountAmount: l.discountAmount, discountStr: l.discountStr }, stored, rate)
      : { unitPrice: l.unitPriceForeign, discountAmount: l.discountAmount, discountStr: l.discountStr }
    const changed = cloning && unstored && resolved.taxRateValue !== stored
      ? `The original line had VAT at ${Number((stored * 100).toFixed(2))}%: this order uses ${Number((resolved.taxRateValue * 100).toFixed(2))}%.`
      : unstored && resolved.taxRateValue !== stored
      ? `No VAT rate is stored on this line: saving applies ${Number((resolved.taxRateValue * 100).toFixed(2))}% (it was ${Number((stored * 100).toFixed(2))}%).`
      : null
    const discount = storedDiscountField({ text: amounts.discountStr, amount: amounts.discountAmount, base: l.qty * amounts.unitPrice })
    return {
      key: makeKey(),
      orderLineId: l.id,
      productId: l.productId ?? '',
      sku: l.sku,
      name: l.description,
      qty: l.qty,
      unitPrice: amounts.unitPrice,
      discount,
      openedDiscount: { field: discount, text: amounts.discountStr },
      productCategory: category,
      giftCard,
      taxRateId: unstored ? resolved.taxRateId : l.taxRateId,
      taxRateValue: rate,
      taxRateName: unstored ? resolved.taxRateName : l.taxRateName,
      taxRateWarning: auto ? [changed, resolved.warning].filter(Boolean).join(' ') || null : null,
      taxRateAutoResolved: auto,
    }
  })
}

/** The order discount field of a saved order. A percentage is of the lines' total after their own discounts, as the form recalculates it. */
function editOrderDiscountFromOrder(order: SoDetail): OpenedDiscount {
  const base = order.lines.reduce((sum, l) => sum + l.qty * l.unitPriceForeign - l.discountAmount, 0)
  return { field: storedDiscountField({ text: order.discountStr, amount: order.discountAmount, base }), text: order.discountStr }
}

/**
 * Shipping as the form shows it: the stored net figure, grossed up by the order's rate when the stored amounts include VAT.
 * `amountsIncludeVat`, not `pricesIncludeVat`: a shop order's flag says how the shop displays prices, while its stored prices are net.
 */
function editShippingFromOrder(order: SoDetail): number {
  const vat = order.taxRatePercent ?? 0
  const gross = order.amountsIncludeVat && vat > 0 ? order.shippingForeign * (1 + vat) : order.shippingForeign
  return Math.round(gross * 100) / 100
}

/** Shipping of a copy: the source's net, at the rate the copy opens with (the chosen VAT Rate, else the products' one). */
function cloneShippingFromOrder(order: SoDetail, lines: LineItem[], taxRates: TaxRateRow[], homeCountry: string | null): number {
  const chosen = taxRates.find((t) => t.id === editSelectedRateId(order.taxRateName, taxRates))
  const country = salesDestinationCountryText(
    (order.shippingAddress as { country?: string | null } | null)?.country,
    (order.billingAddress as { country?: string | null } | null)?.country,
    homeCountry,
  )
  const goods = chosen ? null : shippingRateDecision(lines, taxRates, country, order.shippingForeign)
  return clonedShippingAmount(order, chosen?.rate ?? (goods?.kind === 'goods-rate' ? goods.rate : 0))
}

export function SoFormDialog({ lineProducts = [], warehouses, allocatableWarehouseIds, currencies, taxRates, customers, stockLevels: initialStockLevels, avgCogs: initialAvgCogs, users, currentUserName, companyHomeCountry, order, initialCustomerId, cloneFrom, onClose }: Props) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const baseCurrency = useBaseCurrency()

  // Customer
  const editing = order !== undefined
  // A confirmed (not draft) order being edited, and an order that came from the shop: the latter must be warned, and its save confirmed, before IMS writes an edit WooCommerce will never see.
  const editingConfirmed = editing && order.status !== 'DRAFT'
  const shopLinked = editing && order.hasExternalSource
  const [showDesyncConfirm, setShowDesyncConfirm] = useState(false)
  // A new order started from a customer page is filled in as if that customer had been picked from the list.
  const preset = order ? undefined : customers.find((c) => c.id === initialCustomerId)
  // The saved order the fields start from: the one being edited, or the one being cloned. Only `order` is ever written to.
  const source = order ?? cloneFrom
  // A NEW, EMPTY ORDER (not an edit, not a copy): only this one works out its VAT rate by itself. An edit and a copy keep their own.
  const fresh = source === undefined
  const [customerCompany, setCustomerCompany] = useState(() => customers.find((c) => c.id === (source?.customerId ?? preset?.id))?.company ?? '')
  const [customerId, setCustomerId] = useState(source?.customerId ?? preset?.id ?? '')
  const [openedCustomerId] = useState(customerId)
  const [customerName, setCustomerName] = useState(source?.customerName ?? preset?.fullName ?? '')
  const [customerEmail, setCustomerEmail] = useState(source?.customerEmail ?? preset?.email ?? '')
  const [showNewCustomer, setShowNewCustomer] = useState(false)
  const [billingAddr, setBillingAddr] = useState(source ? formatAddr((source.billingAddress ?? null) as AddressData | null) : preset ? formatAddr(preset.billingAddress) : '')
  const [shippingAddr, setShippingAddr] = useState(source ? formatAddr((source.shippingAddress ?? null) as AddressData | null) : preset ? formatAddr(preset.shippingAddress) : '')
  const [billingAddrObj, setBillingAddrObj] = useState<Record<string, string> | null>((source?.billingAddress ?? preset?.billingAddress ?? null) as Record<string, string> | null)
  const [shippingAddrObj, setShippingAddrObj] = useState<Record<string, string> | null>((source?.shippingAddress ?? preset?.shippingAddress ?? null) as Record<string, string> | null)

  // Order
  const [currency, setCurrency] = useState(source?.currency ?? baseCurrency.code)
  // The rate comes from the fx_rates table through a server action; a missing rate blocks submit and is never replaced by 1.
  // Editing a foreign-currency order reads today's table rate on open (below); submit stays blocked until it arrives.
  const { fx, load: loadFxRate } = useFormFxRate(source && source.currency !== baseCurrency.code ? null : { state: 'base' })
  const fxRate = fx ? usableRate(fx) : null // null while loading or when the currency has no rate: base-currency figures show a dash
  // The rate the line prices are currently expressed at (1 while in the base currency), so a currency change can re-price them.
  // An order being edited is priced at the rate it was saved at.
  const pricedAtRate = useRef(source && source.currency !== baseCurrency.code ? source.fxRateToBase : 1)
  const moneyAnchors = useRef(new Map<string, MoneyAnchor>())
  const latest = useRef({ lines: [] as LineItem[], orderDiscount: '', shippingAmount: 0, fees: [] as FeeLine[] })
  // Pre-select the default warehouse (falls back to the first one).
  const [warehouseId, setWarehouseId] = useState(
    order ? (order.shipFromWarehouseId ?? '')
      : warehouses.find((w) => w.id === cloneFrom?.shipFromWarehouseId)?.id ?? pickDefaultWarehouseId(warehouses),
  )
  // A quote is a draft with a validity date (o3d-ngmt.16). Editing a quote keeps it a quote; a new order may be saved as one.
  const editingQuote = order?.isQuote === true
  const [quoteValidUntil, setQuoteValidUntil] = useState(
    order?.quoteValidUntil ?? addDaysYmd(ymdInZone(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone), DEFAULT_QUOTE_VALIDITY_DAYS),
  )
  const [expectedDelivery, setExpectedDelivery] = useState(order?.expectedDelivery ? order.expectedDelivery.slice(0, 10) : '')
  const [salesRep, setSalesRep] = useState(order ? (order.salesRep ?? currentUserName) : users.find((u) => u.name === cloneFrom?.salesRep)?.name ?? currentUserName)
  const [notes, setNotes] = useState(order?.notes ?? '')
  const [internalNotes, setInternalNotes] = useState(order?.internalNotes ?? '')
  const [taxRateId, setTaxRateId] = useState(source ? editSelectedRateId(source.taxRateName, taxRates) : '')
  // Whether the VAT Rate box was used in this session: "From the products" picked is not the same as nothing picked when the stored rate is gone.
  const [ratePicked, setRatePicked] = useState(false)
  // Says which chosen VAT rates went back to automatic because the customer or destination changed.
  const [vatChangeNotice, setVatChangeNotice] = useState('')
  const [pricesIncludeVat, setPricesIncludeVat] = useState(source ? source.amountsIncludeVat : true)

  // Lines
  const [lines, setLines] = useState<LineItem[]>(() => (source ? editLinesFromOrder(source, lineProducts, taxRates, companyHomeCountry ?? null, cloneFrom !== undefined) : []))
  const [productSearch, setProductSearch] = useState('')
  const [showSearch, setShowSearch] = useState(false)
  // Server-side search (debounced, capped at 20); stock and cost for each match arrive with it and are kept for the lines.
  const productPicker = useProductPickerSearch('sales-order', productSearch, { stockLevels: initialStockLevels, avgCogs: initialAvgCogs, excludeIds: lines.map((l) => l.productId) })
  const stockLevels = productPicker.stockLevels
  const avgCogs = productPicker.avgCogs

  // Shipping, fees & discount
  // The order stores shipping (+ fees) NET and as one figure; the form shows it as entered (gross when prices include VAT) with no separate fee rows.
  const [shippingAmount, setShippingAmount] = useState(() => (
    cloneFrom ? cloneShippingFromOrder(cloneFrom, lines, taxRates, companyHomeCountry ?? null) : source ? editShippingFromOrder(source) : 0
  ))
  const [shippingService, setShippingService] = useState(source?.shippingService ?? '')
  const [fees, setFees] = useState<FeeLine[]>([])
  const [openedOrderDiscount, setOpenedOrderDiscount] = useState(() => (source ? editOrderDiscountFromOrder(source) : undefined))
  const [orderDiscount, setOrderDiscount] = useState(openedOrderDiscount?.field ?? '')
  useEffect(() => { latest.current = { lines, orderDiscount, shippingAmount, fees } }, [lines, orderDiscount, shippingAmount, fees])
  // Editing or cloning: read the table rate of the foreign currency once. The lines stay as saved; the rate guards the write.
  useEffect(() => {
    // A copy is a new order: its prices stand at today's rate, from which a change of currency re-prices them.
    if (source && source.currency !== baseCurrency.code) {
      loadFxRate(source.currency, false, cloneFrom ? (r) => { const today = usableRate(r); if (today !== null) pricedAtRate.current = today } : undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, [])

  const [error, setError] = useState('')

  const selectedTaxRate = taxRates.find((t) => t.id === taxRateId)
  const vatRate = selectedTaxRate?.rate ?? 0

  const orderVatOf = (forLines: LineItem[], country: string | null) => orderVatFor(forLines, taxRates, country)

  // Destination country: shippingAddress.country → billingAddress.country → home
  const destCountry = salesDestinationCountryText(shippingAddrObj?.country, billingAddrObj?.country, companyHomeCountry)

  const salesRates = taxRates.filter((t) => t.usedFor === 'SALES' || t.usedFor === 'BOTH')

  const orderDefault = formOrderDefault(selectedTaxRate)

  function resolveForLine(cat: TaxCategory, giftCard: boolean): ResolvedRate {
    return resolveRateClientSide(cat, destCountry, taxRates, 'SALES', orderDefault, giftCard)
  }

  const symbolMap: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const positionMap: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) {
    symbolMap[c.code] = c.symbol
    positionMap[c.code] = c.symbolPosition
  }
  const sym = symbolMap[currency] ?? currency
  const symPos = positionMap[currency] ?? 'PREFIX'
  const money = (n: number) => formatMoney(n, sym, symPos)

  function setCurrencyAndRate(code: string) {
    setCurrency(code)
    loadFxRate(code, code === baseCurrency.code, (r) => {
      const next = usableRate(r)
      // No rate: the lines keep the prices they have (still in the previous currency) and submit is blocked until a currency with a rate is chosen.
      if (next === null) return
      const from = pricedAtRate.current
      pricedAtRate.current = next
      if (from === next) return
      // Every absolute money amount is restated; percentage discounts stay percentages.
      // Each field remembers its full-precision base amount (moneyAnchors), so A -> B -> A returns the original figure instead of compounding the rounding.
      const cur = latest.current
      const anchors = moneyAnchors.current
      const num = (key: string, v: number) => {
        const r = convertAnchored(v, anchors.get(key), from, next)
        if (r.anchor) anchors.set(key, r.anchor)
        return r.value
      }
      const disc = (key: string, v: string) => {
        if (!readDiscountText(v)) return v // unreadable text is left for the operator to correct, not turned into its leading digits
        const r = convertDiscountAnchored(v, anchors.get(key), from, next)
        if (r.anchor) anchors.set(key, r.anchor)
        return r.value
      }
      setLines(cur.lines.map((l) => {
        const discount = disc(`d:${l.key}`, l.discount)
        return { ...l, unitPrice: num(`p:${l.key}`, l.unitPrice), discount, openedDiscount: openedAfterConversion(l.openedDiscount, l.discount, discount) }
      }))
      const orderDisc = disc('orderDisc', cur.orderDiscount)
      setOrderDiscount(orderDisc)
      setOpenedOrderDiscount((opened) => openedAfterConversion(opened, cur.orderDiscount, orderDisc))
      setShippingAmount(num('ship', cur.shippingAmount))
      setFees(cur.fees.map((f) => ({ ...f, amount: num(`f:${f.key}`, f.amount) })))
    })
  }

  /** Null clears the box. On a new order, a VAT rate chosen for another customer or destination goes back to automatic, and the form says so. */
  function handleCustomerChange(c: OrderFormCustomer | null) {
    setCustomerId(c?.id ?? '')
    setCustomerCompany(c?.company ?? '')
    // An edit or a copy that is cleared keeps what the order already holds, as before.
    if (!c && !fresh) return
    setCustomerName(c?.fullName ?? '')
    setCustomerEmail(c?.email ?? '')
    const billing = c?.billingAddress ?? null
    const shipping = c?.shippingAddress ?? null
    setBillingAddr(formatAddr(billing))
    setShippingAddr(formatAddr(shipping))
    setBillingAddrObj(billing as Record<string, string> | null)
    setShippingAddrObj(shipping as Record<string, string> | null)
    // Compute the new country inline since the address state has not flushed yet.
    const newDest = salesDestinationCountryText(shipping?.country, billing?.country, companyHomeCountry)
    const reset = vatPicksNoLongerHold({
      fresh,
      previousCustomerId: customerId,
      nextCustomerId: c?.id ?? '',
      previousDestination: toIsoCountryCode(destCountry) ?? destCountry,
      nextDestination: toIsoCountryCode(newDest) ?? newDest,
    })
    const droppedRate = reset && selectedTaxRate ? selectedTaxRate : undefined
    const droppedLines = reset ? lines.filter((l) => !l.taxRateAutoResolved) : []
    const newDefault = droppedRate ? formOrderDefault(undefined) : orderDefault
    const nextLines = lines.map((l) => {
      if (!l.taxRateAutoResolved && !reset) return l
      const resolved = resolveRateClientSide(l.productCategory, newDest, taxRates, 'SALES', newDefault, l.giftCard)
      if (l.taxRateAutoResolved && resolved.taxRateValue === l.taxRateValue && resolved.taxRateId === l.taxRateId) {
        return { ...l, taxRateName: resolved.taxRateName, taxRateWarning: resolved.warning }
      }
      return rescaleLineForRate(l, resolved.taxRateValue, {
        taxRateId: resolved.taxRateId,
        taxRateValue: resolved.taxRateValue,
        taxRateName: resolved.taxRateName,
        taxRateWarning: resolved.warning,
        taxRateAutoResolved: true,
      })
    })
    setLines(nextLines)
    if (droppedRate) {
      setTaxRateId('')
      setRatePicked(false)
    }
    // With no order rate chosen, shipping and fees follow the products' rate: when that moves, their net is kept, as the lines' net is.
    if (pricesIncludeVat && (droppedRate || !selectedTaxRate)) {
      const next = isManualOrder(order) ? shippingRateDecision(nextLines, taxRates, newDest, shippingAmount + feesTotal) : null
      const to = amountRateAt(next?.kind === 'goods-rate' ? next.rate : 0)
      setShippingAmount((prev) => rescaleGrossAmount(prev, amountRate, to))
      setFees((prev) => prev.map((f) => ({ ...f, amount: rescaleGrossAmount(f.amount, amountRate, to) })))
    }
    const dropped = [
      droppedRate ? `the order's VAT Rate (${taxRateLabel(droppedRate.name, droppedRate.rate)})` : null,
      droppedLines.length > 0 ? `the VAT rate on ${droppedLines.map((l) => l.sku).join(', ')}` : null,
    ].filter(Boolean)
    setVatChangeNotice(dropped.length > 0 ? `The customer or destination changed, so ${dropped.join(' and ')} went back to automatic. Check the VAT.` : '')
  }

  async function takeExistingCustomer(id: string) {
    const existing = await getOrderFormCustomer(id)
    if (!existing) { setError('That customer cannot be chosen: it is inactive or archived.'); return }
    handleCustomerChange(existing)
    setShowNewCustomer(false)
  }

  function addProduct(p: PickerProduct) {
    if (lines.some((l) => l.productId === p.id)) return
    const resolved = resolveForLine(p.taxCategory, p.giftCard === true)
    const lineRate = resolved.taxRateValue
    // DB prices are net OR gross depending on the product's own
    // salesPriceTaxInclusive flag. Convert using the *resolved* line-level
    // rate so each line grosses-up with its own VAT.
    const dbPrice = p.salesPriceBase ? Number(p.salesPriceBase) : 0
    const dbIsGross = !!p.salesPriceTaxInclusive && lineRate > 0
    const net = dbIsGross ? dbPrice / (1 + lineRate) : dbPrice
    const display = pricesIncludeVat && lineRate > 0 ? net * (1 + lineRate) : net
    const priceInCurrency = display * (currency === baseCurrency.code ? 1 : pricedAtRate.current)
    setLines((prev) => [
      ...prev,
      {
        key: makeKey(),
        productId: p.id,
        sku: p.sku,
        name: p.name,
        qty: 1,
        unitPrice: Math.round(priceInCurrency * 100) / 100,
        discount: '',
        productCategory: p.taxCategory,
        giftCard: p.giftCard === true,
        taxRateId: resolved.taxRateId,
        taxRateValue: resolved.taxRateValue,
        taxRateName: resolved.taxRateName,
        taxRateWarning: resolved.warning,
        taxRateAutoResolved: true,
      },
    ])
    setAddedProducts((prev) => [...prev, p])
    setProductSearch('')
    setShowSearch(false)
  }

  /**
   * Manually override the tax rate for a single line. Sets taxRateAutoResolved=false
   * so subsequent country/default-rate changes don't clobber the user's choice.
   * Rescales the displayed unit price so the underlying net stays the same.
   */
  function setLineTaxRate(lineKey: string, newTaxRateId: string | 'auto') {
    setLines((prev) =>
      prev.map((l) => {
        if (l.key !== lineKey) return l
        if (newTaxRateId === 'auto') {
          const resolved = resolveForLine(l.productCategory, l.giftCard)
          return rescaleLineForRate(l, resolved.taxRateValue, {
            taxRateId: resolved.taxRateId,
            taxRateValue: resolved.taxRateValue,
            taxRateName: resolved.taxRateName,
            taxRateWarning: resolved.warning,
            taxRateAutoResolved: true,
          })
        }
        const picked = taxRates.find((t) => t.id === newTaxRateId)
        if (!picked) return l
        return rescaleLineForRate(l, picked.rate, {
          taxRateId: picked.id,
          taxRateValue: picked.rate,
          taxRateName: picked.name,
          taxRateWarning: null,
          taxRateAutoResolved: false,
        })
      }),
    )
  }

  /**
   * Scale a line's displayed unit price when its rate changes, but only
   * when the form is showing gross prices (so the underlying net stays put).
   */
  function rescaleLineForRate(
    line: LineItem,
    newRate: number,
    patch: Partial<LineItem>,
  ): LineItem {
    if (!pricesIncludeVat || line.taxRateValue === newRate) {
      return { ...line, ...patch }
    }
    const factor = (1 + newRate) / (1 + line.taxRateValue)
    return {
      ...line,
      ...patch,
      unitPrice: Math.round(line.unitPrice * factor * 100) / 100,
    }
  }

  // Toggle between "prices include VAT" and "prices exclude VAT". Scales each
  // line by *its own* rate (lines can now have different rates). Shipping
  // and fees use the order-level rate.
  function toggleIncludeVat(checked: boolean) {
    if (checked !== pricesIncludeVat) {
      setLines((prev) =>
        prev.map((l) => {
          if (l.taxRateValue <= 0) return l
          const factor = checked ? (1 + l.taxRateValue) : 1 / (1 + l.taxRateValue)
          return { ...l, unitPrice: Math.round(l.unitPrice * factor * 100) / 100 }
        }),
      )
      const [from, to] = checked ? [0, amountRate] : [amountRate, 0]
      setShippingAmount((prev) => rescaleGrossAmount(prev, from, to))
      setFees((prev) => prev.map((f) => ({ ...f, amount: rescaleGrossAmount(f.amount, from, to) })))
    }
    setPricesIncludeVat(checked)
  }

  // When the order-level VAT rate changes: re-resolve every auto-resolved
  // line (since the order default may now feed fallback lines) and scale
  // shipping/fees by the new default rate.
  function handleTaxRateChange(newId: string) {
    setRatePicked(true)
    setVatChangeNotice('')
    // With no rate chosen shipping is priced at the products' rate, so choosing or clearing a rate keeps its net amount.
    const unchosen = isManualOrder(order) ? shippingRateDecision(lines, taxRates, destCountry, shippingAmount + feesTotal) : null
    const newRate = taxRates.find((t) => t.id === newId)?.rate ?? (unchosen?.kind === 'goods-rate' ? unchosen.rate : 0)
    if (pricesIncludeVat) {
      setShippingAmount((prev) => rescaleGrossAmount(prev, amountRate, newRate))
      setFees((prev) => prev.map((f) => ({ ...f, amount: rescaleGrossAmount(f.amount, amountRate, newRate) })))
    }
    setTaxRateId(newId)
    // Defer re-resolve until state settles: use the helper directly with
    // the new default baked in.
    const picked = taxRates.find((t) => t.id === newId)
    const newDefault = formOrderDefault(picked)
    setLines((prev) =>
      prev.map((l) => {
        if (!l.taxRateAutoResolved) return l
        const resolved = resolveRateClientSide(l.productCategory, destCountry, taxRates, 'SALES', newDefault, l.giftCard)
        if (resolved.taxRateValue === l.taxRateValue && resolved.taxRateId === l.taxRateId) {
          return { ...l, taxRateWarning: resolved.warning }
        }
        return rescaleLineForRate(l, resolved.taxRateValue, {
          taxRateId: resolved.taxRateId,
          taxRateValue: resolved.taxRateValue,
          taxRateName: resolved.taxRateName,
          taxRateWarning: resolved.warning,
          taxRateAutoResolved: true,
        })
      }),
    )
  }

  function stockAt(productId: string): StockLevelEntry {
    return stockLevels[productId]?.[warehouseId] ?? { total: 0, available: 0 }
  }

  // Calculations — per line with its own VAT rate + discount
  function getLineNet(l: LineItem): number {
    const gross = l.qty * l.unitPrice
    const disc = parseDiscount(l.discount, gross)
    const afterDisc = gross - disc
    return pricesIncludeVat && l.taxRateValue > 0 ? afterDisc / (1 + l.taxRateValue) : afterDisc
  }
  function getLineGross(l: LineItem): number {
    const gross = l.qty * l.unitPrice
    return gross - parseDiscount(l.discount, gross)
  }
  function getLineVat(l: LineItem): number {
    if (pricesIncludeVat) {
      return getLineGross(l) - getLineNet(l)
    }
    return getLineNet(l) * l.taxRateValue
  }

  const linesSubtotalBeforeOrderDisc = lines.reduce((s, l) => s + getLineNet(l), 0)
  const linesGrossBeforeOrderDisc = lines.reduce((s, l) => s + getLineGross(l), 0)
  const orderDiscountAmount = parseDiscount(orderDiscount, linesGrossBeforeOrderDisc)
  const unreadableDiscount = [orderDiscount, ...lines.map((l) => l.discount)].find((text) => !readDiscountText(text))
  // Shipping (+ fees) with no VAT Rate chosen: the rate saving will give it, or why saving will refuse.
  const feesTotal = fees.reduce((s, f) => s + f.amount, 0)
  // `fromProducts` is what choosing no rate would give; it decides the figures only while none is chosen.
  const fromProducts = isManualOrder(order) ? shippingRateDecision(lines, taxRates, destCountry, shippingAmount + feesTotal) : null
  const shippingDecision = selectedTaxRate ? null : fromProducts
  const goodsRate = shippingDecision?.kind === 'goods-rate' ? shippingDecision : null
  const differenceNote = shippingRateDifferenceNote(selectedTaxRate, fromProducts, taxRates)
  const shippingRefusal = shippingDecision?.kind === 'refused' && lines.length > 0 ? shippingDecision.message : null
  // A new order with no rate chosen takes the products' one. With shipping, saving derives it itself; without, the form sends it.
  const vatDefault = fresh && !selectedTaxRate ? orderVatOf(lines, destCountry) : null
  const autoRate = vatDefault?.kind === 'goods-rate' && shippingAmount + feesTotal <= 0 ? vatDefault : null
  // The rate the order's shipping, fees and discount are priced at: the chosen one, else the products' one.
  const headerRate = selectedTaxRate ? vatRate : (goodsRate?.rate ?? autoRate?.rate ?? 0)
  // The rate the typed shipping and fee figures contain when prices include VAT (not the header rate while an order's stored rate is gone and unpicked).
  const amountRateAt = (rate: number) => shippingAmountRate({ opened: order && { ...order, pricesIncludeVat: order.amountsIncludeVat }, rates: taxRates, ratePicked, headerRate: rate })
  const amountRate = amountRateAt(headerRate)
  const exportCovered = fromProducts?.kind === 'not-needed' && fromProducts.exportCovered === true
  // The order's stored rate is no longer available and nothing has been picked yet, on an order that charges shipping.
  const goneRateName = order && isManualOrder(order) && !ratePicked && order.taxRateName && !editSelectedRateId(order.taxRateName, taxRates) && shippingAmount + feesTotal > 0 ? order.taxRateName : null
  const goneRateMovesVat = goneRateName !== null && (goodsRate !== null || exportCovered) && Math.abs(headerRate - (order?.taxRatePercent ?? 0)) > 1e-9
  const orderDiscountNet = pricesIncludeVat && headerRate > 0 ? orderDiscountAmount / (1 + headerRate) : orderDiscountAmount

  const lineSubtotal = linesSubtotalBeforeOrderDisc - orderDiscountNet
  // Line VAT is the sum of each line's own VAT, minus the VAT component of
  // the order discount (which uses the order-level rate).
  const rawLineVat = lines.reduce((s, l) => s + getLineVat(l), 0)
  const orderDiscountVat = pricesIncludeVat
    ? orderDiscountAmount - orderDiscountNet
    : (headerRate > 0 ? orderDiscountNet * headerRate : 0)
  const lineVat = rawLineVat - orderDiscountVat

  const shippingNet = pricesIncludeVat && headerRate > 0 ? shippingAmount / (1 + headerRate) : shippingAmount
  const shippingVat = pricesIncludeVat
    ? shippingAmount - shippingNet
    : (headerRate > 0 ? shippingNet * headerRate : 0)
  const feesNet = pricesIncludeVat && headerRate > 0 ? feesTotal / (1 + headerRate) : feesTotal
  const feesVat = pricesIncludeVat
    ? feesTotal - feesNet
    : (headerRate > 0 ? feesNet * headerRate : 0)
  const totalVat = lineVat + shippingVat + feesVat
  // Grand total = net subtotal (post order discount) + net shipping + net
  // fees + total VAT. Earlier code double-counted shipping/fees VAT by
  // adding it both via totalVat and separately.
  const grandTotal = lineSubtotal + shippingNet + feesNet + totalVat
  // A gift card line that still carries VAT is not posted: say why there was no No VAT rate to give it, or that one is there to choose.
  const taxedGiftCard = lines.find((l) => l.giftCard && l.taxRateValue > 0)
  const giftCardVatNote = taxedGiftCard
    ? findNoVatRate(taxRates).problem ?? `The gift card line "${taxedGiftCard.name}" carries VAT. A gift card is posted with No VAT, so the invoice is not posted while it does.`
    : null
  const totalCogs = lines.reduce((s, l) => s + l.qty * (avgCogs?.[l.productId] ?? 0), 0)
  const linesBeforeAnyDiscount = lines.reduce((s, l) => s + l.qty * l.unitPrice, 0)
  const totalLineDiscounts = lines.reduce((s, l) => s + parseDiscount(l.discount, l.qty * l.unitPrice), 0)
  // VAT by rate for the totals block. Shipping, fees and order-discount VAT go with the order default rate.
  const vatByRate = new Map<number, number>()
  for (const l of lines) {
    const v = getLineVat(l)
    if (v !== 0) vatByRate.set(l.taxRateValue, (vatByRate.get(l.taxRateValue) ?? 0) + v)
  }
  const otherVat = shippingVat + feesVat - orderDiscountVat
  if (otherVat !== 0) vatByRate.set(headerRate, (vatByRate.get(headerRate) ?? 0) + otherVat)
  const vatRows = vatRowsOf(vatByRate)

  // What the form says about the VAT of a new order.
  const destCode = toIsoCountryCode(destCountry) ?? destCountry
  const destName = destCode ? formatCountryDisplay(destCode) : 'an unknown country'
  const destFrom = shippingAddrObj?.country?.trim() ? 'the shipping address'
    : billingAddrObj?.country?.trim() ? 'the billing address'
      : customerId ? "your company's country: the customer has no country" : "your company's country: no customer is chosen yet"
  const standardHere = fresh && lines.length === 0 ? resolveRateClientSide('STANDARD', destCountry, taxRates, 'SALES', formOrderDefault(undefined), false) : null
  // No rate at all for a charged line (no active rate for the country, none general): saving would post it without VAT, so it is refused here.
  const unratedLines = fresh && !selectedTaxRate && salesRates.some((t) => t.active)
    ? lines.filter((l) => !l.taxRateId && getLineGross(l) > 0)
    : []
  const unratedMessage = unratedLines.length > 0
    ? `No VAT rate is set up for ${destName} for ${unratedLines.map((l) => l.sku).join(', ')}. Choose the order's VAT Rate or a rate on the line. The order cannot be saved without one.`
    : null
  const chooseRateNote = vatDefault?.kind === 'choose' && shippingAmount + feesTotal <= 0 && pricesIncludeVat && lines.some((l) => l.taxRateValue > 0)
    ? "The products are not on one VAT rate that the order can take (different rates, a missing rate or reverse charge). Choose the order's VAT Rate, or untick Incl. VAT."
    : null
  const blankRateLabel = !fresh ? (fromProducts?.kind === 'goods-rate' || exportCovered ? 'From the products' : 'No VAT')
    : vatDefault === null || vatDefault.kind === 'no-lines'
      ? (standardHere?.taxRateId ? `Automatic: ${taxRateLabel(standardHere.taxRateName ?? '', standardHere.taxRateValue)}` : 'Automatic (from the products)')
      : vatDefault.kind === 'goods-rate' ? `Automatic: ${taxRateLabel(vatDefault.name, vatDefault.rate)}`
        : vatDefault.kind === 'export' ? 'Automatic (zero-rated export)'
          : "Automatic (each line's own rate)"

  const filteredProducts = productPicker.results
  // The type and "When out of stock" answer of each product on a line: from the saved order's products or the search that added it.
  const [addedProducts, setAddedProducts] = useState<PickerProduct[]>([])
  const productById = new Map([...lineProducts, ...addedProducts].map((p) => [p.id, p]))
  // A copied line may carry a product that has since been archived or withdrawn from sale.
  const unsellableNote = (productId: string) => (cloneFrom ? unsellableLineNote(productById.get(productId)?.lifecycleStatus) : null)
  const unsellableLines = lines.filter((l) => unsellableNote(l.productId) !== null)

  function handleSubmit(isDraft: boolean = false, shopDesyncAcknowledged: boolean = false, asQuote: boolean = false) {
    setError('')
    if (asQuote && !quoteValidUntil) { setError('Enter the date the quote is valid until'); return }
    if (!customerId && !customerName.trim()) { setError('Select or enter a customer'); return }
    if (!lines.length) { setError('Add at least one product'); return }
    if (fxBlocksSubmit(fx)) { setError(fx?.state === 'missing' ? fx.message : 'The exchange rate is still loading'); return }
    if (unreadableDiscount !== undefined) { setError(unreadableDiscountMessage(unreadableDiscount)); return }
    if (cloneFrom && unsellableLines.length > 0) { setError(`Remove the lines that cannot be sold: ${unsellableLines.map((l) => l.sku).join(', ')}`); return }
    if (unratedMessage) { setError(unratedMessage); return }
    // The server refuses this too, with the same text. An order with a posted invoice is left to the server: it asks the export rule of the posted tax codes, which the form does not hold.
    if (shippingRefusal && !order?.accountingInvoiceId) { setError(shippingRefusal); return }
    // The server refuses this too; saying so here saves the round trip (see lib/domain/sales/sales-order-vat-basis.ts).
    if (shippingDecision?.kind !== 'server-decides' && inclusivePricesWithoutOrderRate({ pricesIncludeVat, orderRate: headerRate, anyLineCarriesVat: lines.some((l) => l.taxRateValue > 0) })) {
      setError(INCLUSIVE_PRICES_WITHOUT_ORDER_RATE_MESSAGE)
      return
    }

    // THE DESYNC WARNING: an order from the shop is confirmed here before anything is sent to the server, which refuses an unacknowledged edit anyway.
    if (shopLinked && !shopDesyncAcknowledged) { setShowDesyncConfirm(true); return }

    startTransition(async () => {
      const resolvedName = customerName || customers.find((c) => c.id === customerId)?.fullName || ''
      const payload = {
        customerId: customerId || undefined,
        customerName: resolvedName,
        billingAddress: billingAddrObj ?? undefined,
        shippingAddress: shippingAddrObj ?? undefined,
        customerEmail: customerEmail || undefined,
        currency,
        expectedFxRate: fxRate ?? undefined,
        shipFromWarehouseId: warehouseId || undefined,
        expectedDelivery: expectedDelivery || undefined,
        salesRep: salesRep || undefined,
        notes: notes || undefined,
        internalNotes: internalNotes || undefined,
        shippingService: shippingService || undefined,
        shippingForeign: shippingAmount,
        taxRateName: selectedTaxRate?.name ?? autoRate?.name,
        taxRateValue: selectedTaxRate ? vatRate : (autoRate?.rate ?? 0),
        shippingRateFromProducts: ratePicked && !selectedTaxRate,
        pricesIncludeVat,
        fees: fees.filter((f) => f.amount > 0).map((f) => ({ description: f.description, amount: f.amount })),
        orderDiscountForeign: orderDiscountAmount,
        orderDiscountStr: savedDiscountText(orderDiscount, openedOrderDiscount),
        isDraft,
        ...(cloneFrom ? { clonedFromOrderId: cloneFrom.id } : {}),
        ...(asQuote ? { isQuote: true, quoteValidUntil } : {}),
        lines: lines.map((l) => {
          const gross = l.qty * l.unitPrice
          const disc = parseDiscount(l.discount, gross)
          return {
            orderLineId: l.orderLineId,
            productId: l.productId,
            sku: l.sku,
            description: l.name,
            qty: l.qty,
            unitPriceForeign: l.unitPrice, // original price, NOT discounted
            discountStr: savedDiscountText(l.discount, l.openedDiscount),
            discountAmount: disc,
            taxRateId: l.taxRateAutoResolved ? null : l.taxRateId, // only send explicit overrides
          }
        }),
      }
      if (order) {
        const edited = await updateSalesOrder(order.id, payload, order.updatedAt, shopLinked ? { acknowledgeShopDesync: shopDesyncAcknowledged } : undefined)
        if (edited.success) {
          if (edited.postCommitWarnings?.length) window.alert(`The order was saved, but: ${edited.postCommitWarnings.join('; ')}`)
          router.refresh()
          onClose()
        } else if (isFxRateChangedError(edited.error)) {
          setCurrencyAndRate(currency)
          setError(FX_RATE_CHANGED_FORM_MESSAGE)
        } else {
          setError(edited.error ?? 'Failed to save the order')
        }
        return
      }
      const result = await createSalesOrder(payload)
      if (result.success && result.order) {
        if (result.postCommitWarnings?.length) window.alert(`The order was created, but: ${result.postCommitWarnings.join('; ')}`)
        router.refresh()
        onClose()
        router.push(`/sales/${result.order.id}`)
      } else if (isFxRateChangedError(result.error)) {
        // The table rate moved after the form read it: read it again, re-price from the rate the lines are at, and say so.
        setCurrencyAndRate(currency)
        setError(FX_RATE_CHANGED_FORM_MESSAGE)
      } else {
        setError(result.error ?? 'Failed to create order')
      }
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="w-[95vw] sm:w-[80vw] max-w-[95vw] sm:max-w-[80vw]">
        <DialogHeader>
          <DialogTitle>{editing ? (editingQuote ? 'Edit Quote' : editingConfirmed ? 'Edit Order' : 'Edit Draft Order') : 'New Sales Order'}</DialogTitle>
        </DialogHeader>

        <div className="space-y-6">
          {cloneFrom && (
            <CloneNotice
              sourceReference={cloneFrom.displayOrderNumber}
              sourceTotal={formatMoney(cloneFrom.totalForeign, symbolMap[cloneFrom.currency] ?? cloneFrom.currency, positionMap[cloneFrom.currency] ?? 'PREFIX')}
              goneRateName={cloneFrom.taxRateName && !editSelectedRateId(cloneFrom.taxRateName, taxRates) ? cloneFrom.taxRateName : null}
              unlinkedCustomerName={customers.some((c) => c.id === cloneFrom.customerId) ? null : cloneFrom.customerName}
              unsellableSkus={unsellableLines.map((l) => l.sku)}
            />
          )}
          {/* Customer + Order details */}
          <div className="rounded-md border p-4 space-y-4">
            <h2 className="font-medium text-sm text-muted-foreground uppercase tracking-wide">Order Details</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 *:min-w-0">
              {/* Customer */}
              <div className="space-y-1.5">
                <Label htmlFor="so-customer">Customer *</Label>
                <div className="flex gap-1.5">
                  <CustomerCombobox
                    id="so-customer"
                    selectedLabel={customerName ? `${customerName}${customerCompany ? ` (${customerCompany})` : ''}` : ''}
                    clearable={!!customerId || (fresh && !!customerName)}
                    onSelect={handleCustomerChange}
                  />
                  <Button type="button" variant="outline" size="icon" className="h-9 w-9 shrink-0" onClick={() => setShowNewCustomer(true)} title="New customer" aria-label="New customer">
                    <Plus className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </div>
                {customerEmail && <p className="text-xs text-muted-foreground break-all">{customerEmail}</p>}
                {!fresh && openedCustomerId && !customerId && (
                  <p role="status" className="text-xs text-warning-ink" data-testid="so-customer-unlinked">No longer linked to a customer record. The order keeps this name, email and address. Search to link a customer.</p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label>Currency{currency !== baseCurrency.code ? ' / FX Rate (table rate)' : ''}</Label>
                <div className="flex gap-2">
                  <select value={currency} onChange={(e) => setCurrencyAndRate(e.target.value)} className={`${currency === baseCurrency.code ? 'w-full' : 'w-28'} h-9 rounded-md border border-input bg-background px-3 text-sm font-mono`}>
                    <option value={baseCurrency.code}>{baseCurrency.code} {baseCurrency.symbol}</option>
                    {currencies.filter((c) => c.code !== baseCurrency.code).map((c) => (<option key={c.code} value={c.code}>{c.code} {c.symbol}</option>))}
                  </select>
                  {currency !== baseCurrency.code && (
                    <FxRateInput fx={fx} className="flex-1 min-w-0 h-9 font-mono text-sm" />
                  )}
                </div>
                <FxRateNotice fx={fx} />
              </div>
              <div className="space-y-1.5">
                <Label>Ship From Warehouse</Label>
                <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm">
                  <option value="">Not specified</option>
                  {warehouses.map((w) => (<option key={w.id} value={w.id}>{w.code} — {w.name}</option>))}
                </select>
              </div>
              {(!editing || editingQuote) && (
                <div className="space-y-1.5">
                  <Label>{editingQuote ? 'Quote valid until' : 'Quote valid until (Save as quote only)'}</Label>
                  <Input type="date" value={quoteValidUntil} onChange={(e) => setQuoteValidUntil(e.target.value)} className="h-9 text-sm" />
                </div>
              )}
              <div className="space-y-1.5">
                <Label>Delivery Date</Label>
                <Input type="date" value={expectedDelivery} onChange={(e) => setExpectedDelivery(e.target.value)} className="h-9 text-sm" />
              </div>
              <div className="space-y-1.5">
                <Label>Sales Representative</Label>
                <select value={salesRep} onChange={(e) => setSalesRep(e.target.value)} className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm">
                  {/* The rep an order already has stays visible and is kept, though it can no longer be chosen. */}
                  {salesRep && !users.some((u) => u.name === salesRep) && <option value={salesRep}>{salesRep} (not an active user)</option>}
                  {users.map((u) => (<option key={u.id} value={u.name}>{u.name}</option>))}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="so-vat-rate">VAT Rate</Label>
                <div className="flex items-center gap-3">
                  <select id="so-vat-rate" aria-describedby={fresh ? 'so-vat-note' : undefined} value={goneRateName ? 'gone' : taxRateId} onChange={(e) => handleTaxRateChange(e.target.value)} className="flex-1 min-w-0 h-9 rounded-md border border-input bg-background px-3 text-sm">
                    {goneRateName && <option value="gone" disabled>{goneRateName} (no longer available)</option>}
                    <option value="">{blankRateLabel}</option>
                    {taxRates.filter((t) => t.usedFor === 'SALES' || t.usedFor === 'BOTH').map((t) => (
                      <option key={t.id} value={t.id}>{taxRateLabel(t.name, t.rate)}</option>
                    ))}
                  </select>
                  {/* Always shown: with "No VAT" it used to be hidden while the (default) ticked state still applied, so the prices were read as gross with no way to see or change that. */}
                  <label className="flex items-center gap-1.5 text-sm whitespace-nowrap cursor-pointer">
                    <input type="checkbox" checked={pricesIncludeVat} onChange={(e) => toggleIncludeVat(e.target.checked)} className="rounded border-input" />
                    Incl. VAT
                  </label>
                </div>
                {fresh && (
                  <div id="so-vat-note" className="space-y-1 text-xs" data-testid="order-vat-note">
                    <p className="text-muted-foreground">VAT is worked out for {destName} (from {destFrom}).</p>
                    {standardHere?.warning && <p className="rounded-md bg-warning-soft px-2 py-1 text-warning-ink">{standardHere.warning}</p>}
                    {chooseRateNote && <p className="rounded-md bg-warning-soft px-2 py-1 text-warning-ink">{chooseRateNote}</p>}
                    {unratedMessage && <p className="rounded-md bg-danger-soft px-2 py-1 text-danger-ink">{unratedMessage}</p>}
                  </div>
                )}
                {vatChangeNotice && <p role="status" className="rounded-md bg-warning-soft px-2 py-1 text-xs text-warning-ink" data-testid="order-vat-changed">{vatChangeNotice}</p>}
              </div>
              <div className="space-y-1.5">
                <Label>Customer Notes</Label>
                <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={1} placeholder="Visible on order confirmation & invoice" className="text-sm resize-none" />
              </div>
              <div className="space-y-1.5">
                <Label>Private Notes</Label>
                <Textarea value={internalNotes} onChange={(e) => setInternalNotes(e.target.value)} rows={1} placeholder="Internal only — not visible to customer" className="text-sm resize-none" />
              </div>
            </div>
            {/* Addresses */}
            {(customerId || cloneFrom) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t">
                <div className="text-xs">
                  <span className="text-muted-foreground">Billing:</span> {billingAddr || '—'}
                </div>
                <div className="text-xs">
                  <span className="text-muted-foreground">Shipping:</span> {shippingAddr || '—'}
                </div>
              </div>
            )}
          </div>

          {/* Lines */}
          <div className="rounded-md border p-4 space-y-3">
            <h2 className="font-medium text-sm text-muted-foreground uppercase tracking-wide">Line Items</h2>
            {lines.length > 0 && (
              <Table className="min-w-[800px]">
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">Product</TableHead>
                    {warehouseId && <TableHead className="text-xs text-center w-20">Available</TableHead>}
                    <TableHead className="text-xs text-center w-16">Qty</TableHead>
                    <TableHead className="text-xs text-center w-28">
                      Price ({sym}){pricesIncludeVat ? ' incl.' : ''}
                    </TableHead>
                    <TableHead className="text-xs text-center w-24">Discount</TableHead>
                    <TableHead className="text-xs text-center w-44">VAT</TableHead>
                    <TableHead className="text-xs text-right w-24">Total ({sym})</TableHead>
                    {avgCogs !== null && <TableHead className="text-xs text-right w-20">COGS ({baseCurrency.code})</TableHead>}
                    <TableHead className="w-8"><span className="sr-only">Remove</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {lines.map((line) => {
                    const stock = stockAt(line.productId)
                    const grossTotal = line.qty * line.unitPrice
                    const discAmount = parseDiscount(line.discount, grossTotal)
                    const lineTotal = grossTotal - discAmount
                    const cogs = (avgCogs?.[line.productId] ?? 0) * line.qty
                    // Not for a confirmed order (its own reservation is already out of Available).
                    const product = productById.get(line.productId)
                    const stockNote = warehouseId && !editingConfirmed && product
                      ? orderFormStockNote({ productType: product.type, qty: line.qty, warehouseId, stockByWarehouse: stockLevels[line.productId], allocatableWarehouseIds, oversellAllowed: product.oversellAllowed !== false })
                      : null
                    return (
                      <TableRow key={line.key}>
                        <TableCell>
                          <ProductLink productId={line.productId} sku={line.sku} name={line.name} />
                          <OrderLineNotes notes={[unsellableNote(line.productId)]} />
                          <OrderLineNotes notes={[line.taxRateWarning, stockNote]} />
                        </TableCell>
                        {warehouseId && (
                          <TableCell className={`text-right text-xs tabular-nums ${stock.available < line.qty ? 'text-destructive font-medium' : 'text-muted-foreground'}`}>
                            {stock.available}
                          </TableCell>
                        )}
                        <TableCell>
                          <Input type="number" min="1" step="1" value={line.qty}
                            onChange={(e) => setLines((p) => p.map((l) => l.key === line.key ? { ...l, qty: Number(e.target.value) || 0 } : l))}
                            className="h-7 text-sm text-right w-16 ml-auto" />
                        </TableCell>
                        <TableCell>
                          <Input type="number" min="0" step="0.01" value={line.unitPrice}
                            onChange={(e) => setLines((p) => p.map((l) => l.key === line.key ? { ...l, unitPrice: Number(e.target.value) || 0 } : l))}
                            className="h-7 text-sm text-right w-28 ml-auto font-mono" />
                        </TableCell>
                        <TableCell>
                          <Input
                            aria-invalid={!readDiscountText(line.discount)}
                            title={readDiscountText(line.discount) ? undefined : unreadableDiscountMessage(line.discount)}
                            value={line.discount}
                            onChange={(e) => setLines((p) => p.map((l) => l.key === line.key ? { ...l, discount: e.target.value } : l))}
                            placeholder={`${sym} or %`}
                            className={`h-7 text-sm text-right w-24 ml-auto font-mono ${discAmount > 0 ? 'text-destructive' : ''}`}
                          />
                        </TableCell>
                        <TableCell>
                          <select
                            value={line.taxRateAutoResolved ? 'auto' : (line.taxRateId ?? '')}
                            onChange={(e) => setLineTaxRate(line.key, e.target.value as string)}
                            aria-label={`VAT rate for ${line.sku}`}
                            className="h-7 text-xs rounded-md border border-input bg-background px-1.5 font-mono w-44 ml-auto block"
                            title={`Auto-resolved from ${line.productCategory}`}
                          >
                            <option value="auto">Auto {taxPercentText(line.taxRateValue)}</option>
                            {salesRates.map((t) => (
                              <option key={t.id} value={t.id}>{taxRateLabel(t.name, t.rate)}</option>
                            ))}
                          </select>
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs">{money(lineTotal)}</TableCell>
                        {avgCogs !== null && <TableCell className="text-right font-mono text-xs text-muted-foreground">{formatMoney(cogs, baseCurrency.symbol, baseCurrency.symbolPosition)}</TableCell>}
                        <TableCell>
                          <button type="button" aria-label={`Remove ${line.sku}`} onClick={() => setLines((p) => p.filter((l) => l.key !== line.key))} className="text-muted-foreground hover:text-destructive">
                            <X className="h-4 w-4" />
                          </button>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            )}
            {giftCardVatNote && <p className="text-xs text-yellow-600" data-testid="gift-card-vat-note">{giftCardVatNote}</p>}
            {/* Product search */}
            <div className="relative">
              <div className="relative flex-1">
                <Search className="absolute left-2.5 top-2 h-4 w-4 text-muted-foreground" />
                <Input placeholder="Search product to add…" value={productSearch}
                  onChange={(e) => { setProductSearch(e.target.value); setShowSearch(true) }}
                  onFocus={() => setShowSearch(true)} className="pl-8 h-8 text-sm" />
              </div>
              {showSearch && productSearch && (
                <div className="absolute z-10 top-9 left-0 right-0 bg-popover border rounded-md shadow-md max-h-64 overflow-y-auto">
                  {filteredProducts.filter((p) => !lines.some((l) => l.productId === p.id)).map((p) => {
                    const stock = stockAt(p.id)
                    return (
                      <button key={p.id} type="button" className="w-full flex items-center justify-between px-3 py-2 hover:bg-accent text-sm text-left" onMouseDown={() => addProduct(p)}>
                        <ProductIdentity name={p.name} sku={p.sku} />
                        <span className="text-xs text-muted-foreground ml-2 shrink-0">
                          {warehouseId ? `${stock.available} avail` : ''}
                          {p.salesPriceBase ? ` · ${formatMoney(Number(p.salesPriceBase), baseCurrency.symbol, baseCurrency.symbolPosition)}` : ''}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Shipping & Fees */}
          <div className="rounded-md border p-4 space-y-3">
            <h2 className="font-medium text-sm text-muted-foreground uppercase tracking-wide">Shipping & Fees</h2>
            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <Label className="w-full sm:w-24 shrink-0 text-sm">Shipping</Label>
              <Input
                value={shippingService}
                onChange={(e) => setShippingService(e.target.value)}
                placeholder="e.g. Royal Mail, DPD Next Day"
                className="flex-1 min-w-[140px] h-8 text-sm"
              />
              <div className="flex items-center gap-2">
                {symbolPosition(sym) === 'PREFIX' && <span className="text-xs text-muted-foreground shrink-0">{sym}</span>}
                <Input type="number" min="0" step="0.01" value={shippingAmount}
                  onChange={(e) => setShippingAmount(Number(e.target.value) || 0)}
                  className="w-28 h-8 text-sm text-right font-mono" />
                {symbolPosition(sym) === 'POSTFIX' && <span className="text-xs text-muted-foreground shrink-0">{sym}</span>}
                {(taxRateId || goodsRate) && (
                  <span className="text-xs text-muted-foreground shrink-0">
                    {pricesIncludeVat ? 'incl.' : 'excl.'} VAT
                  </span>
                )}
              </div>
            </div>
            {goodsRate && (
              <p className="text-xs text-muted-foreground" data-testid="shipping-vat-rate">
                VAT on shipping: {goodsRate.name} ({Number((goodsRate.rate * 100).toFixed(2))}%), from the products.
              </p>
            )}
            {isManualOrder(order) && selectedTaxRate && shippingAmount + feesTotal > 0 && (
              <p className="text-xs text-muted-foreground" data-testid="shipping-vat-rate">
                VAT on shipping: {selectedTaxRate.name} ({Number((vatRate * 100).toFixed(2))}%), the chosen VAT Rate.
              </p>
            )}
            {goneRateMovesVat && (
              <p className="text-xs text-yellow-600" data-testid="shipping-vat-gone">
                {order?.accountingInvoiceId
                  ? `The VAT rate "${goneRateName}" is no longer available. Choose the VAT rate for shipping: the order cannot be saved without one.`
                  : `The VAT rate "${goneRateName}" is no longer available. Saving taxes shipping at ${Number((headerRate * 100).toFixed(2))}% instead of ${Number(((order?.taxRatePercent ?? 0) * 100).toFixed(2))}%: the total changes from ${money(order?.totalForeign ?? 0)} to ${money(grandTotal)}.`}
              </p>
            )}
            {differenceNote && <p className="text-xs text-yellow-600" data-testid="shipping-vat-differs">{differenceNote}</p>}
            {shippingRefusal && <p className="text-xs text-destructive" data-testid="shipping-vat-refusal">{shippingRefusal}</p>}
            {order && isManualOrder(order) && !order.taxRateName && order.shippingForeign > 0 && goodsRate && goodsRate.rate > 0 && (
              <p className="text-xs text-yellow-600" data-testid="shipping-vat-change">
                This order was saved with no VAT on shipping. Saving adds it: the total changes from {money(order.totalForeign)} to {money(grandTotal)}.
              </p>
            )}
            {fees.map((f) => (
              <div key={f.key} className="flex flex-wrap items-center gap-2">
                <Input placeholder="Fee description" value={f.description}
                  onChange={(e) => setFees((p) => p.map((ff) => ff.key === f.key ? { ...ff, description: e.target.value } : ff))}
                  className="flex-1 min-w-[140px] h-8 text-sm" />
                <div className="flex items-center gap-2">
                  {symbolPosition(sym) === 'PREFIX' && <span className="text-xs text-muted-foreground w-8 text-right">{sym}</span>}
                  <Input type="number" min="0" step="0.01" value={f.amount}
                    onChange={(e) => setFees((p) => p.map((ff) => ff.key === f.key ? { ...ff, amount: Number(e.target.value) || 0 } : ff))}
                    className="w-28 h-8 text-sm text-right font-mono" />
                  {symbolPosition(sym) === 'POSTFIX' && <span className="text-xs text-muted-foreground w-8">{sym}</span>}
                  <button type="button" aria-label={`Remove fee ${f.description || '(no description)'}`} onClick={() => setFees((p) => p.filter((ff) => ff.key !== f.key))} className="text-muted-foreground hover:text-destructive">
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
            <Button variant="outline" size="sm" onClick={() => setFees((p) => [...p, { key: makeKey(), description: '', amount: 0 }])}>
              <Plus className="h-3 w-3 mr-1" />Add Fee
            </Button>
          </div>

          {/* Totals */}
          {lines.length > 0 && (
            <div className="rounded-md border p-4">
              <div className="flex sm:justify-end">
                <div className="text-sm space-y-1 w-full sm:min-w-72 sm:w-auto">
                  <OrderFormTotals
                    money={money}
                    pricesIncludeVat={pricesIncludeVat}
                    subtotal={linesBeforeAnyDiscount}
                    lineDiscounts={totalLineDiscounts}
                    orderDiscount={orderDiscountAmount}
                    orderDiscountInput={(
                      <Input
                        aria-label="Order Discount"
                        aria-invalid={!readDiscountText(orderDiscount)}
                        value={orderDiscount}
                        onChange={(e) => setOrderDiscount(e.target.value)}
                        placeholder={`${sym} or %`}
                        className={`h-6 text-xs text-right w-20 font-mono ${orderDiscountAmount > 0 ? 'text-destructive' : ''}`}
                      />
                    )}
                    orderDiscountProblem={unreadableDiscount !== undefined ? unreadableDiscountMessage(unreadableDiscount) : undefined}
                    shipping={shippingAmount}
                    fees={feesTotal}
                    vatRows={vatRows}
                    total={grandTotal}
                    totalNote={currency !== baseCurrency.code && <span className="text-muted-foreground font-normal ml-2">({fxRate === null ? '—' : formatMoney(grandTotal / fxRate, baseCurrency.symbol, baseCurrency.symbolPosition)})</span>}
                  />
                  {avgCogs !== null && (
                    <>
                  <div className="flex justify-between text-muted-foreground border-t pt-1">
                    <span>Est. COGS</span>
                    <span className="font-mono">{formatMoney(totalCogs, baseCurrency.symbol, baseCurrency.symbolPosition)}</span>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>Est. Margin</span>
                    <span className="font-mono">{fxRate === null ? '—' : formatMoney((lineSubtotal / fxRate) - totalCogs, baseCurrency.symbol, baseCurrency.symbolPosition)}</span>
                  </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          {editing ? (
            <Button onClick={() => handleSubmit(true, false, editingQuote)} disabled={isPending || fxBlocksSubmit(fx)}>
              {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Save changes
            </Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => handleSubmit(true)} disabled={isPending || fxBlocksSubmit(fx)}>
                {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Save as Draft
              </Button>
              <Button variant="outline" onClick={() => handleSubmit(true, false, true)} disabled={isPending || fxBlocksSubmit(fx)} title="A quote reserves no stock and is not sent to the warehouse or invoiced; convert it to an order when the customer accepts.">
                {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Save as quote
              </Button>
              <Button onClick={() => handleSubmit(false)} disabled={isPending || fxBlocksSubmit(fx)}>
                {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Create Order
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
      {showNewCustomer && (
        <CustomerFormDialog
          customer={null}
          onClose={() => setShowNewCustomer(false)}
          onCreated={handleCustomerChange}
          onUseExisting={takeExistingCustomer}
        />
      )}
      {showDesyncConfirm && (
        <Dialog open onOpenChange={() => {}}>
          <DialogContent showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>This edit will not reach WooCommerce</DialogTitle>
            </DialogHeader>
            <p className="text-sm" data-testid="shop-desync-warning">{SHOP_DESYNC_WARNING}</p>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowDesyncConfirm(false)}>Go back</Button>
              <Button onClick={() => { setShowDesyncConfirm(false); handleSubmit(true, true) }}>Edit anyway</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Dialog>
  )
}
