'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Plus, Pencil, X, Loader2, Check, ChevronLeft, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CountrySelect } from '@/components/ui/country-select'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { createSupplier, updateSupplier, importSuppliersCsv, importSupplierProductsCsv, type SupplierRow, type SupplierInput } from '@/app/actions/suppliers'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { supplierListMatches } from '@/lib/domain/lists/supplier-search'
import { supplierDeactivateCopy } from '@/lib/suppliers/deactivate-copy'
import { CsvBar } from '@/components/ui/csv-bar'
import { searchListExport } from '@/lib/domain/lists/list-export'
import type { TaxRateRow } from '@/app/actions/settings'
import type { CurrencyRow } from '@/app/actions/currencies'
import { focusFirstInvalid } from '@/lib/forms/field-errors'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'

type Props = {
  /** From the address (`?search=`, the top-bar search's "See all"). */
  initialSearch?: string
  initialSuppliers: SupplierRow[]
  /** purchasing.create and inventory.prices: the product costs file writes cost figures (enforced again on the server). */
  canImportCosts: boolean
  taxRates: TaxRateRow[]
  currencies: CurrencyRow[]
}

type FormState = {
  name: string
  contactName: string
  email: string
  phone: string
  addressLine1: string
  addressLine2: string
  city: string
  county: string
  postcode: string
  country: string
  currency: string
  taxRateId: string
  vatNumber: string
  accountNumber: string
  paymentTermsDays: string
  prepaid: boolean
  manualDeliveryDays: string
  notes: string
}

const EMPTY_FORM: FormState = {
  name: '',
  contactName: '',
  email: '',
  phone: '',
  addressLine1: '',
  addressLine2: '',
  city: '',
  county: '',
  postcode: '',
  country: '',
  currency: '',
  taxRateId: '',
  vatNumber: '',
  accountNumber: '',
  paymentTermsDays: '',
  prepaid: false,
  manualDeliveryDays: '',
  notes: '',
}

function buildEmptyForm(baseCurrencyCode: string): FormState {
  return { ...EMPTY_FORM, currency: baseCurrencyCode }
}

function supplierToForm(s: SupplierRow): FormState {
  return {
    name: s.name,
    contactName: s.contactName ?? '',
    email: s.email ?? '',
    phone: s.phone ?? '',
    addressLine1: s.addressLine1 ?? '',
    addressLine2: s.addressLine2 ?? '',
    city: s.city ?? '',
    county: s.county ?? '',
    postcode: s.postcode ?? '',
    country: s.country ?? '',
    currency: s.currency,
    taxRateId: s.taxRateId ?? '',
    vatNumber: s.vatNumber ?? '',
    accountNumber: s.accountNumber ?? '',
    paymentTermsDays: s.paymentTermsDays?.toString() ?? '',
    prepaid: s.prepaid ?? false,
    manualDeliveryDays: s.manualDeliveryDays?.toString() ?? '',
    notes: s.notes ?? '',
  }
}

function formToInput(f: FormState): SupplierInput {
  return {
    name: f.name,
    contactName: f.contactName || undefined,
    email: f.email || undefined,
    phone: f.phone || undefined,
    addressLine1: f.addressLine1 || undefined,
    addressLine2: f.addressLine2 || undefined,
    city: f.city || undefined,
    county: f.county || undefined,
    postcode: f.postcode || undefined,
    country: f.country || undefined,
    currency: f.currency,
    taxRateId: f.taxRateId || null,
    vatNumber: f.vatNumber || undefined,
    accountNumber: f.accountNumber || undefined,
    paymentTermsDays: f.paymentTermsDays ? parseInt(f.paymentTermsDays) : null,
    prepaid: f.prepaid,
    manualDeliveryDays: f.manualDeliveryDays ? parseInt(f.manualDeliveryDays) : null,
    notes: f.notes || undefined,
  }
}

export function SupplierFormDialog({
  supplier,
  taxRates,
  currencies,
  baseCurrencyCode,
  baseCurrencySymbol,
  onClose,
}: {
  supplier: SupplierRow | null
  taxRates: TaxRateRow[]
  currencies: CurrencyRow[]
  baseCurrencyCode: string
  baseCurrencySymbol: string
  onClose: () => void
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [form, setForm] = useState<FormState>(supplier ? supplierToForm(supplier) : buildEmptyForm(baseCurrencyCode))
  const [error, setError] = useState('')
  const [nameError, setNameError] = useState('')
  const bodyRef = useRef<HTMLDivElement>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)

  function set<K extends keyof FormState>(field: K, value: FormState[K]) {
    setForm((prev) => ({ ...prev, [field]: value }))
    if (field === 'name') setNameError('')
  }

  // On a failed submit, focus the invalid field, or bring the form-level
  // message into view (it sits at the top of the dialog body).
  useEffect(() => {
    if (!nameError && !error) return
    if (!focusFirstInvalid(bodyRef.current)) errorRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [nameError, error])

  function handleSave() {
    setError('')
    setNameError('')
    if (!form.name.trim()) { setNameError('Enter a supplier name.'); return }

    startTransition(async () => {
      const input = formToInput(form)
      const result = supplier
        ? await updateSupplier(supplier.id, input)
        : await createSupplier(input)

      if (result.success) {
        router.refresh()
        onClose()
      } else {
        setError(result.error ?? 'Save failed')
      }
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-w-xl sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{supplier ? 'Edit Supplier' : 'New Supplier'}</DialogTitle>
        </DialogHeader>

        <div ref={bodyRef} className="space-y-4 text-sm">
          {error && <p ref={errorRef} role="alert" className="text-destructive text-sm">{error}</p>}
          <div className="space-y-1.5">
            <Label htmlFor="supplier-name">Name *</Label>
            <Input
              id="supplier-name"
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
              className="h-9"
              aria-invalid={!!nameError}
              aria-describedby={nameError ? 'supplier-name-error' : undefined}
            />
            {nameError && <p id="supplier-name-error" className="text-xs text-destructive">{nameError}</p>}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="supplier-contact">Contact Name</Label>
              <Input id="supplier-contact" value={form.contactName} onChange={(e) => set('contactName', e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="supplier-email">Email</Label>
              <Input id="supplier-email" type="email" value={form.email} onChange={(e) => set('email', e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="supplier-phone">Phone</Label>
              <Input id="supplier-phone" value={form.phone} onChange={(e) => set('phone', e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="supplier-currency">Currency</Label>
              <select
                id="supplier-currency"
                value={form.currency}
                onChange={(e) => set('currency', e.target.value)}
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm font-mono"
              >
                <option value={baseCurrencyCode}>{baseCurrencyCode} {baseCurrencySymbol}</option>
                {currencies.filter((c) => c.code !== baseCurrencyCode).map((c) => (
                  <option key={c.code} value={c.code}>{c.code} {c.symbol}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="supplier-tax-rate">Default VAT Rate</Label>
              <select
                id="supplier-tax-rate"
                value={form.taxRateId}
                onChange={(e) => set('taxRateId', e.target.value)}
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="">No VAT</option>
                {taxRates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({(t.rate * 100).toFixed(0)}%)
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="supplier-vat-number">VAT Number</Label>
              <Input id="supplier-vat-number" value={form.vatNumber} onChange={(e) => set('vatNumber', e.target.value)} className="h-9" />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="supplier-address1">Address Line 1</Label>
            <Input id="supplier-address1" value={form.addressLine1} onChange={(e) => set('addressLine1', e.target.value)} className="h-9" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="supplier-address2">Address Line 2</Label>
            <Input id="supplier-address2" value={form.addressLine2} onChange={(e) => set('addressLine2', e.target.value)} className="h-9" />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="supplier-city">City</Label>
              <Input id="supplier-city" value={form.city} onChange={(e) => set('city', e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="supplier-county">County</Label>
              <Input id="supplier-county" value={form.county} onChange={(e) => set('county', e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="supplier-postcode">Postcode</Label>
              <Input id="supplier-postcode" value={form.postcode} onChange={(e) => set('postcode', e.target.value)} className="h-9" />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="supplier-country">Country</Label>
              <CountrySelect id="supplier-country" value={form.country} onChange={(value) => set('country', value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="supplier-account">Account Number</Label>
              <Input id="supplier-account" value={form.accountNumber} onChange={(e) => set('accountNumber', e.target.value)} className="h-9" placeholder="Your ref with supplier" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="supplier-terms">Payment Terms (days)</Label>
              <Input
                id="supplier-terms"
                type="number" min={0}
                value={form.paymentTermsDays}
                onChange={(e) => set('paymentTermsDays', e.target.value)}
                className="h-9"
                placeholder="30"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-start gap-2 text-sm">
              <input
                id="supplier-prepaid"
                type="checkbox"
                checked={form.prepaid}
                onChange={(e) => set('prepaid', e.target.checked)}
                aria-describedby="supplier-prepaid-help"
                className="mt-0.5 h-4 w-4"
              />
              <div>
                <label htmlFor="supplier-prepaid" className="font-medium">Prepaid / deposit supplier</label>
                <p id="supplier-prepaid-help" className="text-xs text-muted-foreground">
                  Allow bills for this supplier to be raised before goods are received. Pay-on-receipt
                  suppliers (default) can only be billed up to the net received quantity.
                </p>
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="supplier-delivery">Delivery Time (days)</Label>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <div className="text-xs text-muted-foreground mb-1">Average (from history)</div>
                <div className="h-9 flex items-center px-3 rounded-md border border-input bg-muted/30 font-mono text-sm">
                  {supplier && supplier.avgDeliveryDays != null ? (
                    <span>
                      {supplier.avgDeliveryDays}d
                      <span className="text-muted-foreground ml-1.5 text-xs font-sans">
                        (from {supplier.avgDeliveryDaysCount} PO{supplier.avgDeliveryDaysCount === 1 ? '' : 's'})
                      </span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground text-xs font-sans">No received POs yet</span>
                  )}
                </div>
              </div>
              <div>
                <div id="supplier-delivery-override" className="text-xs text-muted-foreground mb-1">Manual override</div>
                <Input
                  id="supplier-delivery"
                  aria-describedby="supplier-delivery-override"
                  type="number" min={0}
                  value={form.manualDeliveryDays}
                  onChange={(e) => set('manualDeliveryDays', e.target.value)}
                  className="h-9"
                  placeholder="e.g. 14"
                />
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="supplier-notes">Notes</Label>
            <Textarea id="supplier-notes" value={form.notes} onChange={(e) => set('notes', e.target.value)} rows={2} className="text-sm resize-none" />
          </div>

        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button onClick={handleSave} disabled={isPending}>
            {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            {supplier ? 'Save Changes' : 'Create Supplier'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function SuppliersClient({ initialSuppliers, taxRates, currencies, canImportCosts, initialSearch = '' }: Props) {
  const baseCurrency = useBaseCurrency()
  const router = useRouter()
  const searchParams = useSearchParams()
  const [, startTransition] = useTransition()
  const [editing, setEditing] = useState<SupplierRow | null | undefined>(undefined)
  const [toggling, setToggling] = useState<string | null>(null)

  // Auto-open edit dialog when navigated with ?edit=<supplierId> (render-time)
  const editId = searchParams.get('edit')
  const [prevEditId, setPrevEditId] = useState<string | null>(null)
  if (editId && editId !== prevEditId) {
    setPrevEditId(editId)
    const match = initialSuppliers.find((s) => s.id === editId)
    if (match) setEditing(match)
  }
  if (!editId && prevEditId) {
    setPrevEditId(null)
  }

  const [confirmDeactivate, setConfirmDeactivate] = useState<SupplierRow | null>(null)

  function requestToggleActive(s: SupplierRow) {
    if (s.active) setConfirmDeactivate(s)
    else handleToggleActive(s)
  }

  function handleToggleActive(s: SupplierRow) {
    setConfirmDeactivate(null)
    setToggling(s.id)
    startTransition(async () => {
      await updateSupplier(s.id, { active: !s.active })
      router.refresh()
      setToggling(null)
    })
  }

  const [search, setSearch] = useState(initialSearch)
  const query = search.trim()
  const matching = query
    ? initialSuppliers.filter((s) => supplierListMatches(s, query))
    : initialSuppliers
  const active = matching.filter((s) => s.active)
  const inactive = matching.filter((s) => !s.active)
  const csv = searchListExport('/api/export/suppliers', search)
  const costsCsv = searchListExport('/api/export/supplier-products', search)

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <Link href="/purchase-orders" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-4 w-4" />
          Purchase Orders
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <CsvBar exportUrl={csv.exportUrl} exportLabel={csv.filtered ? 'Export filtered CSV (active only)' : undefined} templateUrl="/api/export/suppliers?template=1" importAction={importSuppliersCsv} />
          {canImportCosts && <CsvBar exportUrl={costsCsv.exportUrl} exportLabel={costsCsv.filtered ? 'Export filtered CSV' : undefined} templateUrl="/api/export/supplier-products?template=1" importAction={importSupplierProductsCsv} label="Product costs CSV" />}
          <Button size="sm" onClick={() => setEditing(null)}>
            <Plus className="h-4 w-4 mr-1" />New Supplier
          </Button>
        </div>
      </div>

      {initialSuppliers.length > 0 && (
        <div className="relative max-w-xs">
          <Search aria-hidden="true" className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input aria-label="Search suppliers" placeholder="Search suppliers…" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-8 h-8 text-sm" />
        </div>
      )}

      {initialSuppliers.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-8">No suppliers yet. Add your first supplier.</p>
      ) : matching.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-8">No supplier matches your search.</p>
      ) : (
        <Table className="rounded-md border min-w-[800px]">
          <TableHeader className="bg-muted/50">
            <TableRow>
              <TableHead className="px-4 text-xs">Name</TableHead>
              <TableHead className="px-4 text-xs">Contact</TableHead>
              <TableHead className="px-4 text-xs">Email</TableHead>
              <TableHead className="px-4 text-xs">Currency</TableHead>
              <TableHead className="px-4 text-xs">VAT Rate</TableHead>
              <TableHead className="px-4 text-xs">Terms</TableHead>
              <TableHead className="px-4 text-xs">Delivery</TableHead>
              <TableHead className="px-4 text-xs">Status</TableHead>
              <TableHead className="w-16"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {[...active, ...inactive].map((s) => (
              <TableRow key={s.id} className={!s.active ? 'bg-muted/50 text-muted-foreground' : ''}>
                <TableCell className="px-4 font-medium">
                  <Link href={`/purchase-orders/suppliers/${s.id}`} className="text-primary hover:underline">{s.name}</Link>
                </TableCell>
                <TableCell className="px-4 text-muted-foreground">{s.contactName ?? '—'}</TableCell>
                <TableCell className="px-4 text-muted-foreground">{s.email ?? '—'}</TableCell>
                <TableCell className="px-4 font-mono text-xs">{s.currency}</TableCell>
                <TableCell className="px-4 text-xs">
                  {s.taxRateName
                    ? <span>{s.taxRateName} ({(s.taxRate! * 100).toFixed(0)}%)</span>
                    : <span className="text-muted-foreground">—</span>}
                </TableCell>
                <TableCell className="px-4 text-muted-foreground">{s.paymentTermsDays ? `${s.paymentTermsDays}d` : '—'}</TableCell>
                <TableCell className="px-4 text-xs">
                  {s.manualDeliveryDays != null ? (
                    <span>
                      <span className="font-mono">{s.manualDeliveryDays}d</span>
                      <span className="text-muted-foreground ml-1">(manual)</span>
                    </span>
                  ) : s.avgDeliveryDays != null ? (
                    <span>
                      <span className="font-mono">{s.avgDeliveryDays}d</span>
                      <span className="text-muted-foreground ml-1">(avg of {s.avgDeliveryDaysCount})</span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="px-4">
                  <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium border ${
                    s.active
                      ? 'bg-green-100 text-green-800 border-green-200 dark:bg-green-900 dark:text-green-200'
                      : 'bg-muted text-muted-foreground border-border'
                  }`}>
                    {s.active ? 'Active' : 'Inactive'}
                  </span>
                </TableCell>
                <TableCell className="px-4">
                  <div className="flex items-center gap-1 justify-end">
                    <Button
                      variant="ghost" size="sm" className="h-7 w-7 p-0"
                      aria-label={`Edit ${s.name}`} title={`Edit ${s.name}`}
                      onClick={() => setEditing(s)}
                    >
                      <Pencil className="h-3 w-3" />
                    </Button>
                    <Button
                      variant="ghost" size="sm" className="h-7 w-7 p-0"
                      aria-label={s.active ? `Deactivate ${s.name}` : `Reactivate ${s.name}`}
                      title={s.active ? `Deactivate ${s.name}` : `Reactivate ${s.name}`}
                      onClick={() => requestToggleActive(s)}
                      disabled={toggling === s.id}
                    >
                      {toggling === s.id
                        ? <Loader2 className="h-3 w-3 animate-spin" />
                        : s.active
                          ? <X className="h-3 w-3 text-muted-foreground" />
                          : <Check className="h-3 w-3 text-muted-foreground" />}
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {(() => {
        const copy = supplierDeactivateCopy(confirmDeactivate?.name ?? '')
        return (
          <ConfirmDialog
            open={confirmDeactivate !== null}
            onOpenChange={(open) => { if (!open) setConfirmDeactivate(null) }}
            title={copy.title}
            confirmLabel={copy.confirmLabel}
            destructive
            description={<ul className="list-disc space-y-1 pl-5">{copy.effects.map((line) => <li key={line}>{line}</li>)}</ul>}
            onConfirm={() => { if (confirmDeactivate) handleToggleActive(confirmDeactivate) }}
          />
        )
      })()}

      {editing !== undefined && (
        <SupplierFormDialog
          supplier={editing}
          taxRates={taxRates}
          currencies={currencies}
          baseCurrencyCode={baseCurrency.code}
          baseCurrencySymbol={baseCurrency.symbol}
          onClose={() => setEditing(undefined)}
        />
      )}
    </div>
  )
}
