'use client'

import { useState } from 'react'

import { runTestQuote } from '@/app/actions/cart-quote-test'
import type { AddressData } from '@/app/actions/customers'
import { useProductPickerSearch } from '@/components/inventory/use-product-picker-search'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { CountrySelect } from '@/components/ui/country-select'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import type { Quote, QuoteLine } from '@/lib/domain/cart/quote/types'
import { toIsoCountryCode } from '@/lib/countries'

import {
  EMPTY_FORM, STEP_NAMES, buildRequest, latestOnly, money, pricedShippingRows, reasonText, silentSources, traceText, type BasketFormState,
} from './quote-texts'

export type QuoteCustomer = {
  id: string; name: string; company: string | null; taxNumber: string | null
  shippingAddress: AddressData | null; billingAddress: AddressData | null
}
type CurrencyOption = { code: string; name: string }
type FreeOption = { id: string; label: string; net: string }

const DUTY_FIELDS = [
  ['duty', 'Duty'], ['salesTax', 'Import sales tax'], ['additional', 'Additional charges'], ['excise', 'Excise'], ['handling', 'Carrier handling'],
] as const
const MONEY_PATTERN = '\\d{1,8}(\\.\\d{1,2})?'

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}

export function BasketForm({ initial = EMPTY_FORM, customers, currencies, freeOptions, pending, onChange, onSubmit }: {
  initial?: BasketFormState
  customers: QuoteCustomer[]
  currencies: CurrencyOption[]
  freeOptions: FreeOption[]
  pending: boolean
  onChange?: (form: BasketFormState) => void
  onSubmit: (form: BasketFormState) => void
}) {
  const [form, setForm] = useState(initial)
  const [search, setSearch] = useState('')
  const picker = useProductPickerSearch('sales-order', search, { excludeIds: form.lines.map((line) => line.productId) })
  const update = (patch: Partial<BasketFormState>) => {
    const next = { ...form, ...patch }
    setForm(next)
    onChange?.(next)
  }
  const textField = (id: string, label: string, key: 'vatNumber' | 'eori' | 'state' | 'postcode' | 'city' | 'line1' | 'line2' | 'company') => (
    <Field id={id} label={label}>
      <Input id={id} maxLength={200} value={form[key]} onChange={(event) => update({ [key]: event.target.value })} />
    </Field>
  )
  const chooseCustomer = (customerId: string) => {
    const customer = customers.find((c) => c.id === customerId)
    const address = customer?.shippingAddress ?? customer?.billingAddress
    update({
      customerId,
      ...(customer && { vatNumber: customer.taxNumber ?? '', company: customer.company ?? '' }),
      ...(address && {
        country: toIsoCountryCode(address.country) ?? '', state: address.county ?? '', postcode: address.postcode ?? '',
        city: address.city ?? '', line1: address.line1 ?? '', line2: address.line2 ?? '',
      }),
    })
  }
  const rows = pricedShippingRows(form.shipping)

  return (
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); onSubmit(form) }}>
      <fieldset className="space-y-2">
        <legend className="font-semibold">Products</legend>
        <Field id="cq-search" label="Add a product">
          <Input id="cq-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="SKU, name or barcode" autoComplete="off" />
        </Field>
        <p className="sr-only" role="status">{search.trim() && !picker.searching ? `${picker.results.length} products found` : ''}</p>
        {search.trim() !== '' && (
          <ul className="max-h-48 overflow-y-auto rounded-md border">
            {picker.results.map((product) => (
              <li key={product.id}>
                <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-muted" onClick={() => {
                  update({ lines: [...form.lines, { productId: product.id, label: `${product.sku} ${product.name}`, quantity: '1' }] })
                  setSearch('')
                }}>
                  {product.sku} {product.name}
                </button>
              </li>
            ))}
            {!picker.searching && picker.results.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">No product found.</li>}
          </ul>
        )}
        {form.lines.map((line, index) => (
          <div key={line.productId} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 text-sm">{line.label}</span>
            <Input aria-label={`Quantity of ${line.label}`} className="w-24" type="number" min={1} max={100000} step={1} required value={line.quantity}
              onChange={(event) => update({ lines: form.lines.map((l, i) => (i === index ? { ...l, quantity: event.target.value } : l)) })} />
            <Button type="button" variant="outline" size="sm" onClick={() => update({ lines: form.lines.filter((_, i) => i !== index) })}>
              Remove<span className="sr-only"> {line.label}</span>
            </Button>
          </div>
        ))}
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="font-semibold">Customer and delivery address</legend>
        <Field id="cq-customer" label="Customer">
          <Select id="cq-customer" value={form.customerId} onChange={(event) => chooseCustomer(event.target.value)}>
            <option value="">Guest</option>
            {customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}
          </Select>
        </Field>
        <Field id="cq-type" label="Customer type">
          <Select id="cq-type" value={form.customerType} onChange={(event) => update({ customerType: event.target.value === 'business' ? 'business' : 'private' })}>
            <option value="private">Private</option>
            <option value="business">Business</option>
          </Select>
        </Field>
        {textField('cq-vat', 'VAT number', 'vatNumber')}
        {textField('cq-eori', 'EORI', 'eori')}
        <Field id="cq-country" label="Country">
          <CountrySelect id="cq-country" value={form.country} onChange={(country) => update({ country })} />
        </Field>
        {textField('cq-state', 'State or county', 'state')}
        {textField('cq-postcode', 'Postcode', 'postcode')}
        {textField('cq-city', 'City', 'city')}
        {textField('cq-line1', 'Address line 1', 'line1')}
        {textField('cq-line2', 'Address line 2', 'line2')}
        {textField('cq-company', 'Company', 'company')}
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="font-semibold">Currency and codes</legend>
        <Field id="cq-currency" label="Currency">
          <Select id="cq-currency" value={form.currency} onChange={(event) => update({ currency: event.target.value })}>
            {currencies.map((currency) => <option key={currency.code} value={currency.code}>{currency.code} ({currency.name})</option>)}
          </Select>
        </Field>
        <Field id="cq-codes" label="Codes (coupons and store credit, one per line)">
          <Textarea id="cq-codes" rows={2} autoComplete="off" value={form.codes} onChange={(event) => update({ codes: event.target.value })} />
        </Field>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="font-semibold">Test shipping (amounts in the chosen currency, without VAT)</legend>
        {form.shipping.map((row, index) => {
          const change = (patch: Partial<typeof row>) => update({ shipping: form.shipping.map((r, i) => (i === index ? { ...r, ...patch } : r)) })
          return (
            <div key={index} className="grid grid-cols-2 gap-2">
              <Field id={`cq-ship-label-${index}`} label={`Shipping name ${index + 1}`}>
                <Input id={`cq-ship-label-${index}`} maxLength={200} value={row.label} onChange={(event) => change({ label: event.target.value })} />
              </Field>
              <Field id={`cq-ship-net-${index}`} label={`Shipping price ${index + 1}`}>
                <Input id={`cq-ship-net-${index}`} inputMode="decimal" pattern={MONEY_PATTERN} value={row.net} onChange={(event) => change({ net: event.target.value })} />
              </Field>
            </div>
          )
        })}
        {form.shipping.length < 5 && (
          <Button type="button" variant="outline" size="sm" onClick={() => update({ shipping: [...form.shipping, { label: 'Test shipping', net: '' }] })}>
            Add a shipping price
          </Button>
        )}
        <Field id="cq-ship-option" label="Chosen shipping option">
          <Select id="cq-ship-option" value={form.shippingOptionId} onChange={(event) => update({ shippingOptionId: event.target.value })}>
            <option value="">None</option>
            {rows.map((row, index) => <option key={`test-${index + 1}`} value={`test-${index + 1}`}>{row.label} ({row.net})</option>)}
            {rows.length === 0 && <option value="test-1">The first typed price</option>}
            {freeOptions.map((option) => <option key={option.id} value={option.id}>{option.label} (free shipping)</option>)}
          </Select>
        </Field>
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="font-semibold">Test duty quote and business identifier check</legend>
        <p className="text-sm text-muted-foreground sm:col-span-2">Leave all duty amounts empty for no duty quote: an order that needs one is then incomplete.</p>
        {DUTY_FIELDS.map(([key, label]) => (
          <Field key={key} id={`cq-duty-${key}`} label={label}>
            <Input id={`cq-duty-${key}`} inputMode="decimal" pattern={MONEY_PATTERN} value={form.duty[key]} onChange={(event) => update({ duty: { ...form.duty, [key]: event.target.value } })} />
          </Field>
        ))}
        <Field id="cq-business-id" label="Business identifier check answers">
          <Select id="cq-business-id" value={form.businessId} onChange={(event) => update({ businessId: event.target.value as BasketFormState['businessId'] })}>
            <option value="invalid">Not valid</option>
            <option value="valid">Valid</option>
            <option value="unavailable">No answer</option>
          </Select>
        </Field>
      </fieldset>

      <Button type="submit">{pending ? 'Calculate again' : 'Calculate'}</Button>
    </form>
  )
}

const rate = (taxRate: string | null) => (taxRate === null ? 'not known' : `${Number((Number(taxRate) * 100).toFixed(4))}%`)

function LinesTable({ lines, currency }: { lines: QuoteLine[]; currency: string }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {['Product', 'Quantity', 'Unit price', 'Rule discount', 'Coupon discount', 'Net', 'VAT rate', 'VAT'].map((head) => <TableHead key={head}>{head}</TableHead>)}
        </TableRow>
      </TableHeader>
      <TableBody>
        {lines.map((line, index) => (
          <TableRow key={index}>
            <TableCell>{line.description}<span className="block text-xs text-muted-foreground">{line.sku}</span></TableCell>
            <TableCell>{line.quantity}</TableCell>
            <TableCell>{money(line.unitPrice, currency)}</TableCell>
            <TableCell>{money(line.ruleDiscount, currency)}</TableCell>
            <TableCell>{money(line.couponDiscount, currency)}</TableCell>
            <TableCell>{money(line.net, currency)}</TableCell>
            <TableCell>{rate(line.taxRate)}</TableCell>
            <TableCell>{money(line.tax, currency)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

export function QuoteResultView({ quote }: { quote: Quote }) {
  const { currency } = quote
  const silent = silentSources(quote.trace)
  const steps = [...new Set(quote.trace.map((entry) => entry.step))].sort((a, b) => a - b)
  const sum = (label: string, value: string, strong = false) => (
    <TableRow key={label} className={strong ? 'font-semibold' : undefined}>
      <TableCell>{label}</TableCell>
      <TableCell className="text-right">{value}</TableCell>
    </TableRow>
  )

  return (
    <div className="space-y-4">
      {quote.status === 'incomplete' && (
        <Card className="space-y-2 p-4">
          <h2 className="font-semibold">This quote is incomplete, so it has no total</h2>
          <ul className="list-disc pl-5 text-sm">{quote.reasons.map((reason) => <li key={reason}>{reasonText(reason)}</li>)}</ul>
          {silent.length > 0 && <ul className="list-disc pl-5 text-sm">{silent.map((sentence) => <li key={sentence}>{sentence}</li>)}</ul>}
        </Card>
      )}
      {quote.rejectedCodes.length > 0 && (
        <Card className="p-4 text-sm">
          {quote.rejectedCodes.map(({ index, reason }) => <p key={index}>Code {index + 1} was not accepted: {reason.replaceAll('_', ' ')}.</p>)}
        </Card>
      )}

      <Card className="space-y-2 p-4">
        <h2 className="font-semibold">Lines</h2>
        <LinesTable lines={quote.lines} currency={currency} />
      </Card>

      <Card className="space-y-2 p-4">
        <h2 className="font-semibold">Shipping and fees</h2>
        <Table>
          <TableHeader>
            <TableRow>{['Charge', 'Net', 'VAT rate', 'VAT'].map((head) => <TableHead key={head}>{head}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {quote.shipping && (
              <TableRow>
                <TableCell>{quote.shipping.label}</TableCell>
                <TableCell>{money(quote.shipping.net, currency)}</TableCell>
                <TableCell>{rate(quote.shipping.taxRate)}</TableCell>
                <TableCell>{money(quote.shipping.tax, currency)}</TableCell>
              </TableRow>
            )}
            {quote.fees.map((fee, index) => (
              <TableRow key={index}>
                <TableCell>{fee.label}</TableCell>
                <TableCell>{money(fee.net, currency)}</TableCell>
                <TableCell>{fee.taxable ? rate(fee.taxRate) : 'no VAT'}</TableCell>
                <TableCell>{fee.taxable ? money(fee.tax, currency) : money('0.00', currency)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {quote.shippingOptions.length > 0 && (
          <p className="text-sm text-muted-foreground">
            Shipping options offered: {quote.shippingOptions.map((option) => `${option.label} ${money(option.net, currency)}`).join(', ')}
          </p>
        )}
      </Card>

      {quote.status === 'complete' && (
        <Card className="space-y-2 p-4">
          <h2 className="font-semibold">Totals</h2>
          <Table>
            <TableBody>
              {sum('Goods', money(quote.totals.goodsSubtotal, currency))}
              {sum('Rule discounts', money(quote.totals.ruleDiscountTotal, currency))}
              {sum('Coupon discounts', money(quote.totals.couponDiscountTotal, currency))}
              {sum('Goods after discounts', money(quote.totals.goodsNet, currency))}
              {sum('Shipping', money(quote.totals.shippingNet, currency))}
              {sum('Fees', money(quote.totals.feesNet, currency))}
              {quote.totals.taxByRate.map((tax) => sum(`VAT at ${rate(tax.rate)}`, money(tax.tax, currency)))}
              {sum('VAT total', money(quote.totals.taxTotal, currency))}
              {sum('Grand total', money(quote.totals.grandTotal, currency), true)}
              {sum('Store credit applied', money(quote.credit.total, currency))}
              {sum('Amount due', money(quote.amountDue, currency), true)}
            </TableBody>
          </Table>
        </Card>
      )}

      <Card className="p-4">
        <details>
          <summary className="cursor-pointer font-semibold">How it was worked out</summary>
          {steps.map((step) => (
            <section key={step} className="mt-3">
              <h3 className="text-sm font-semibold">{STEP_NAMES[step]}</h3>
              <ul className="text-sm">
                {quote.trace.filter((entry) => entry.step === step).map((entry, index) => (
                  <li key={index} className="break-words">
                    {traceText(entry.code)} <code className="text-xs text-muted-foreground">{entry.code}</code>
                    {Object.entries(entry.detail).map(([key, value]) => <span key={key} className="ml-2 text-muted-foreground">{key}: {String(value)}</span>)}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </details>
      </Card>
    </div>
  )
}

export function CartQuoteClient({ customers, currencies }: { customers: QuoteCustomer[]; currencies: CurrencyOption[] }) {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<BasketFormState>(EMPTY_FORM)
  const [quote, setQuote] = useState<Quote | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [startRequest] = useState(latestOnly)

  const calculate = async (submitted: BasketFormState) => {
    const isLatest = startRequest()
    setForm(submitted)
    setOpen(false)
    setPending(true)
    setError('')
    setQuote(null)
    const { input, options } = buildRequest(submitted, new Date().toISOString())
    try {
      const answer = await runTestQuote(input, options)
      if (isLatest()) setQuote(answer)
    } catch {
      // What was thrown is not shown: it must not repeat anything of the basket.
      if (isLatest()) setError('The quote could not be calculated. Check the quantities and amounts, and that the cart engine is still switched on.')
    }
    if (isLatest()) setPending(false)
  }

  const status = pending ? 'Calculating…' : error || (quote === null ? '' : quote.status === 'complete'
    ? `Quote complete. Amount due ${money(quote.amountDue, quote.currency)}.`
    : 'Quote incomplete. The reasons are listed below.')

  return (
    <div className="space-y-4">
      <Button onClick={() => setOpen(true)}>New test quote</Button>
      <p aria-live="polite" role="status" className="text-sm">{status}</p>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] w-[95vw] max-w-[95vw] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Test basket</DialogTitle>
          </DialogHeader>
          <BasketForm initial={form} customers={customers} currencies={currencies} pending={pending} onChange={setForm} onSubmit={calculate}
            freeOptions={(quote?.shippingOptions ?? []).filter((option) => option.source === 'free_shipping')} />
        </DialogContent>
      </Dialog>
      {quote && <QuoteResultView quote={quote} />}
    </div>
  )
}
