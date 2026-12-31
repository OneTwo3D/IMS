'use client'

import { useRef, useState } from 'react'

import { runTestQuote } from '@/app/actions/cart-quote-test'
import type { AddressData } from '@/app/actions/customers'
import { ProductIdentity } from '@/components/inventory/product-identity'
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

import {
  EMPTY_FORM, STEP_NAMES, addShippingRow, applyCustomer, buildRequest, codesProblem, detailText, differsFromPriced, discountUnknown, dropUnpricedChoice,
  enterChoice, feeUnknown, isOutdated, latestOnly, leaveShippingPrice, money, percent, pricedShippingRows, pricedSummary, reasonSentence, rejectionText,
  removeShippingRow, setShippingRow, afterQuote, silentSources, taxRows, traceText, type BasketFormState, type ListedOption,
} from './quote-texts'

export type QuoteCustomer = {
  id: string; name: string; company: string | null; taxNumber: string | null
  shippingAddress: AddressData | null; billingAddress: AddressData | null
}
type CurrencyOption = { code: string; name: string }
type OfferedOption = { id: string; label: string; net: string; source: string } & ListedOption

const DUTY_FIELDS = [
  ['duty', 'Duty'], ['salesTax', 'Import sales tax'], ['additional', 'Additional charges'], ['unionHandling', 'Union handling fee within the additional charges'],
  ['excise', 'Excise'], ['handling', 'Carrier handling'],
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

type PickedProduct = { id: string; sku: string; name: string; barcode?: string | null }

/** Enter in the product search (a barcode scanner sends one) adds a product or does nothing: it never submits the basket. */
export function handleSearchEnter<T extends PickedProduct>(
  event: { key: string; preventDefault: () => void }, search: { results: T[]; searching: boolean; query: string }, add: (product: T) => void,
) {
  if (event.key !== 'Enter') return
  event.preventDefault()
  if (search.searching) return
  const chosen = enterChoice(search.results, search.query)
  if (chosen) add(chosen)
}

export function BasketForm({ initial = EMPTY_FORM, customers, currencies, offered, pending, onChange, onSubmit }: {
  initial?: BasketFormState
  customers: QuoteCustomer[]
  currencies: CurrencyOption[]
  offered: OfferedOption[] // what the last quote offered that is chosen by its own id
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
  const chooseCustomer = (customerId: string) => update(applyCustomer(form, customers.find((c) => c.id === customerId) ?? null))
  const enteredWithPrice = useRef(false)
  const add = (product: PickedProduct) => {
    update({ lines: [...form.lines, { productId: product.id, label: `${product.name} (${product.sku})`, name: product.name, sku: product.sku, quantity: '1' }] })
    setSearch('')
  }
  const codes = codesProblem(form.codes)
  const live = form.providers === 'live'
  const rows = live ? [] : pricedShippingRows(form.shipping)
  const unpricedChoice = live ? undefined : form.shipping.find((row) => row.key === form.shippingOptionId && row.net.trim() === '')
  const free = offered.filter((option) => option.source === 'free_shipping')
  const quoted = live ? offered.filter((option) => option.source === 'provider') : []
  // A choice belongs to the source that listed it: the other source starts with none, typed rows with the first.
  const chooseSource = (value: string) => update(value === 'live'
    ? { providers: 'live', shippingOptionId: '' }
    : { providers: 'test', shippingOptionId: form.shipping[0]!.key })

  return (
    <form className="space-y-4" onSubmit={(event) => {
      event.preventDefault()
      if (codes) return
      const sent = dropUnpricedChoice(form)
      if (sent !== form) update(sent)
      onSubmit(sent)
    }}>
      <fieldset className="space-y-2">
        <legend className="font-semibold">Products</legend>
        <Field id="cq-search" label="Add a product">
          <Input id="cq-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="SKU, name or barcode" autoComplete="off"
            onKeyDown={(event) => handleSearchEnter(event, { results: picker.results, searching: picker.searching, query: search }, add)} />
        </Field>
        <p className="sr-only" role="status">{search.trim() && !picker.searching ? `${picker.results.length} products found` : ''}</p>
        {search.trim() !== '' && (
          <ul className="max-h-48 overflow-y-auto rounded-md border">
            {picker.results.map((product) => (
              <li key={product.id}>
                <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-muted" onClick={() => add(product)}>
                  <ProductIdentity name={product.name} sku={product.sku} />
                </button>
              </li>
            ))}
            {!picker.searching && picker.results.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">No product found.</li>}
          </ul>
        )}
        {form.lines.map((line, index) => (
          <div key={line.productId} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 text-sm">{line.name ? <ProductIdentity name={line.name} sku={line.sku} /> : line.label}</span>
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
        {form.customerType === 'private' && form.vatNumber.trim() !== '' && (
          <p className="text-sm text-muted-foreground sm:col-span-2">A VAT number has no effect for a private customer.</p>
        )}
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
          <Textarea id="cq-codes" rows={2} autoComplete="off" value={form.codes} aria-invalid={codes ? true : undefined}
            aria-describedby={codes ? 'cq-codes-problem' : undefined} onChange={(event) => update({ codes: event.target.value })} />
        </Field>
        {codes && <p id="cq-codes-problem" role="alert" className="text-sm text-destructive sm:col-span-2">{codes}</p>}
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="font-semibold">Shipping (amounts in the chosen currency, without VAT)</legend>
        <Field id="cq-providers" label="Shipping prices from">
          <Select id="cq-providers" value={form.providers} onChange={(event) => chooseSource(event.target.value)}>
            <option value="test">Typed here (test values)</option>
            <option value="live">Calcurates, with duty from Dutify</option>
          </Select>
        </Field>
        {live && (
          <p className="text-sm text-muted-foreground">
            Calculate asks Calcurates for shipping prices and, where duty is needed, Dutify for the duty, each within a daily allowance of requests. Each Dutify request is billed. Choose a shipping option that is offered and calculate again.
          </p>
        )}
        {!live && form.shipping.map((row, index) => {
          const number = index + 1
          return (
            <div key={row.key} className="flex flex-wrap items-end gap-2">
              <Field id={`cq-ship-label-${row.key}`} label={`Shipping name ${number}`}>
                <Input id={`cq-ship-label-${row.key}`} maxLength={200} value={row.label} onChange={(event) => update(setShippingRow(form, row.key, { label: event.target.value }))} />
              </Field>
              <Field id={`cq-ship-net-${row.key}`} label={`Shipping price ${number}`}>
                <Input id={`cq-ship-net-${row.key}`} inputMode="decimal" pattern={MONEY_PATTERN} value={row.net}
                  onFocus={() => { enteredWithPrice.current = row.net.trim() !== '' }}
                  onBlur={() => { const left = leaveShippingPrice(form, row.key, enteredWithPrice.current); if (left !== form) update(left) }}
                  onChange={(event) => { if (event.target.value.trim() !== '') enteredWithPrice.current = true; update(setShippingRow(form, row.key, { net: event.target.value })) }} />
              </Field>
              {form.shipping.length > 1 && (
                <Button type="button" variant="outline" size="sm" onClick={() => update(removeShippingRow(form, row.key))}>
                  Remove<span className="sr-only"> shipping price {number}</span>
                </Button>
              )}
            </div>
          )
        })}
        {!live && form.shipping.length < 5 && (
          <Button type="button" variant="outline" size="sm" onClick={() => update(addShippingRow(form))}>
            Add a shipping price
          </Button>
        )}
        <Field id="cq-ship-option" label="Chosen shipping option">
          <Select id="cq-ship-option" value={form.shippingOptionId} onChange={(event) => update({ shippingOptionId: event.target.value })}>
            <option value="">None chosen</option>
            {rows.map((row) => <option key={row.key} value={row.key}>{row.label} ({row.net})</option>)}
            {unpricedChoice && <option value={unpricedChoice.key}>Shipping price {form.shipping.indexOf(unpricedChoice) + 1} (no price yet)</option>}
            {quoted.map((option) => <option key={option.id} value={option.id}>{option.label} ({isOutdated(option, form) ? 'earlier price, not current' : option.net})</option>)}
            {free.map((option) => <option key={option.id} value={option.id}>{option.label} (free shipping{isOutdated(option, form) ? ', not current' : ''})</option>)}
          </Select>
        </Field>
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="font-semibold">{live ? 'Business identifier check (test value)' : 'Test duty quote and business identifier check'}</legend>
        {!live && <p className="text-sm text-muted-foreground sm:col-span-2">Leave all duty amounts empty for no duty quote: an order that needs one is then incomplete.</p>}
        {!live && DUTY_FIELDS.map(([key, label]) => (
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

function LinesTable({ lines, currency, unknown }: { lines: QuoteLine[]; currency: string; unknown: { rule: boolean; coupon: boolean } }) {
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
            <TableCell><ProductIdentity name={line.description} sku={line.sku} /></TableCell>
            <TableCell>{line.quantity}</TableCell>
            <TableCell>{money(line.unitPrice, currency)}</TableCell>
            <TableCell>{money(unknown.rule ? null : line.ruleDiscount, currency)}</TableCell>
            <TableCell>{money(unknown.coupon ? null : line.couponDiscount, currency)}</TableCell>
            <TableCell>{money(line.net, currency)}</TableCell>
            <TableCell>{percent(line.taxRate)}</TableCell>
            <TableCell>{money(line.tax, currency)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

export function QuoteResultView({ quote, labels = {}, taxRateNames = {}, summary, changed = false }: {
  quote: Quote
  labels?: Record<string, string> // IMS product id to SKU and name, of the basket that was priced
  taxRateNames?: Record<string, string>
  summary?: string
  changed?: boolean // the form no longer asks what was priced
}) {
  const { currency } = quote
  const silent = silentSources(quote.trace)
  const steps = [...new Set(quote.trace.map((entry) => entry.step))].sort((a, b) => a - b)
  const sum = (label: string, value: string, strong = false, key = label) => (
    <TableRow key={key} className={strong ? 'font-semibold' : undefined}>
      <TableCell>{label}</TableCell>
      <TableCell className="text-right">{value}</TableCell>
    </TableRow>
  )

  return (
    <div className="space-y-4">
      {changed && <p className="text-sm font-semibold">This result is for the basket before your changes.</p>}
      {summary && <p className="text-sm text-muted-foreground">{summary}</p>}
      {quote.status === 'incomplete' && (
        <Card className="space-y-2 p-4">
          <h2 className="font-semibold">This quote is incomplete, so it has no total</h2>
          <ul className="list-disc pl-5 text-sm">{quote.reasons.map((reason) => <li key={reason}>{reasonSentence(reason, quote.trace, labels, quote.details)}</li>)}</ul>
        </Card>
      )}
      {silent.length > 0 && (
        <Card className="p-4">
          <ul className="list-disc pl-5 text-sm">{silent.map((sentence) => <li key={sentence}>{sentence}</li>)}</ul>
        </Card>
      )}
      {quote.rejectedCodes.length > 0 && (
        <Card className="p-4 text-sm">
          {quote.rejectedCodes.map(({ index, reason }, position) => (
            <p key={position}>Code {index + 1} was not accepted: {rejectionText(reason)}. <code className="text-xs text-muted-foreground">{reason}</code></p>
          ))}
        </Card>
      )}

      <Card className="space-y-2 p-4">
        <h2 className="font-semibold">Lines</h2>
        <LinesTable lines={quote.lines} currency={currency} unknown={discountUnknown(quote)} />
      </Card>

      <Card className="space-y-2 p-4">
        <h2 className="font-semibold">Shipping and fees</h2>
        {quote.trace.some((entry) => entry.code === 'shipping_not_needed') && (
          <p className="text-sm">Nothing has to be shipped: every product in this basket is virtual.</p>
        )}
        <Table>
          <TableHeader>
            <TableRow>{['Charge', 'Net', 'VAT rate', 'VAT'].map((head) => <TableHead key={head}>{head}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {quote.shipping && (
              <TableRow>
                <TableCell>{quote.shipping.label}</TableCell>
                <TableCell>{money(quote.shipping.net, currency)}</TableCell>
                <TableCell>{percent(quote.shipping.taxRate)}</TableCell>
                <TableCell>{money(quote.shipping.tax, currency)}</TableCell>
              </TableRow>
            )}
            {quote.fees.map((fee, index) => (
              <TableRow key={index}>
                <TableCell>{fee.label}</TableCell>
                <TableCell>{money(fee.net, currency)}</TableCell>
                <TableCell>{fee.taxable ? percent(fee.taxRate) : 'no VAT'}</TableCell>
                <TableCell>{fee.taxable ? money(fee.tax, currency) : money('0.00', currency)}</TableCell>
              </TableRow>
            ))}
            {feeUnknown(quote) && (
              <TableRow>
                <TableCell>Duty and customs fees</TableCell>
                <TableCell>not known</TableCell>
                <TableCell>not known</TableCell>
                <TableCell>not known</TableCell>
              </TableRow>
            )}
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
              {taxRows(quote.totals.taxByRate, taxRateNames).map((row) => sum(row.label, money(row.tax, currency), false, row.key))}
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
                    {Object.entries(entry.detail).map(([key, value]) => <span key={key} className="ml-2 text-muted-foreground">{detailText(key, value, currency, labels)}</span>)}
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

type Result = { quote: Quote; priced: BasketFormState }

export function CartQuoteClient({ customers, currencies, taxRateNames }: { customers: QuoteCustomer[]; currencies: CurrencyOption[]; taxRateNames: Record<string, string> }) {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<BasketFormState>(EMPTY_FORM)
  const [result, setResult] = useState<Result | null>(null)
  // Kept through a calculation and an error: only a new quote says what is offered now.
  const [offered, setOffered] = useState<OfferedOption[]>([])
  const [dropped, setDropped] = useState(0) // how often a choice was taken away: the open form is made anew from `form` then
  const [notice, setNotice] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [startRequest] = useState(latestOnly)

  const calculate = async (submitted: BasketFormState) => {
    const isLatest = startRequest()
    setForm(submitted)
    setOpen(false)
    setPending(true)
    setError('')
    setNotice(false)
    setResult(null)
    const { input, options } = buildRequest(submitted)
    try {
      const quote = await runTestQuote(input, options)
      if (isLatest()) {
        const after = afterQuote(submitted, offered, quote)
        const settled = after.settle(submitted)
        setOffered(after.offered)
        setResult({ quote, priced: settled.form })
        if (settled.dropped) {
          setForm((current) => after.settle(current).form)
          setDropped((count) => count + 1)
          setNotice(true)
        }
      }
    } catch {
      // What was thrown is not shown: it must not repeat anything of the basket.
      if (isLatest()) setError('The quote could not be calculated. Check the quantities and amounts, and that the cart engine is still switched on.')
    }
    if (isLatest()) setPending(false)
  }

  const quote = result?.quote ?? null
  const status = pending ? 'Calculating…' : error || (quote === null ? '' : quote.status === 'complete'
    ? `Quote complete. Amount due ${money(quote.amountDue, quote.currency)}.`
    : 'Quote incomplete. The reasons are listed below.')

  return (
    <div className="space-y-4">
      <Button onClick={() => setOpen(true)}>New test quote</Button>
      <p aria-live="polite" role="status" className="text-sm">
        {status}{notice && ' The shipping option that was chosen is no longer offered for this basket, so no shipping option is chosen.'}
      </p>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] w-[95vw] max-w-[95vw] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Test basket</DialogTitle>
          </DialogHeader>
          <BasketForm key={dropped} initial={form} customers={customers} currencies={currencies} pending={pending} onChange={setForm} onSubmit={calculate}
            offered={offered} />
        </DialogContent>
      </Dialog>
      {result && (
        <QuoteResultView quote={result.quote} taxRateNames={taxRateNames} summary={pricedSummary(result.priced, result.quote)}
          changed={differsFromPriced(result.priced, form)} labels={Object.fromEntries(result.priced.lines.map((line) => [line.productId, line.label]))} />
      )}
    </div>
  )
}
