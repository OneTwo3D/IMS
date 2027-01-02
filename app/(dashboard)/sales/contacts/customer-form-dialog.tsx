'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CountrySelect } from '@/components/ui/country-select'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { createCustomer, updateCustomer, findCustomerDuplicates, type CustomerRow, type CustomerInput, type CustomerDuplicate, type AddressData } from '@/app/actions/customers'
import { INVALID_CUSTOMER_EMAIL_ERROR, isAcceptableCustomerEmail } from '@/lib/customers/email'

function AddressFields({ idPrefix, label, value, onChange }: { idPrefix: string; label: string; value: AddressData; onChange: (v: AddressData) => void }) {
  function set(field: keyof AddressData, val: string) { onChange({ ...value, [field]: val }) }
  const field = (key: keyof AddressData, name: string) => (
    <Input value={value[key] ?? ''} onChange={(e) => set(key, e.target.value)} placeholder={name} aria-label={`${label} ${name.toLowerCase()}`} className="h-8 text-sm" />
  )
  return (
    <div className="space-y-2">
      {field('line1', 'Address line 1')}
      {field('line2', 'Address line 2')}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
        {field('city', 'City')}
        {field('county', 'County')}
        {field('postcode', 'Postcode')}
      </div>
      <CountrySelect id={`${idPrefix}-country`} aria-label={`${label} country`} value={value.country ?? ''} onChange={(country) => set('country', country)} blankLabel="Country" className="h-8 text-sm" />
    </div>
  )
}

/**
 * What the dialog sends for an optional field: the typed value; when editing, '' for a field that had a value and was emptied (so it is cleared);
 * otherwise nothing, which leaves the stored value alone.
 */
export function optionalFieldValue(typed: string, stored: string | null | undefined): string | undefined {
  if (typed) return typed
  return stored ? '' : undefined
}

type CustomerFormDialogProps = {
  customer: CustomerRow | null
  onClose: () => void
  /** Opened inside another form: told the customer just created. */
  onCreated?: (customer: CustomerRow) => void
  /** Opened inside another form: lets an existing duplicate be taken instead of creating one (leaving the page would lose the form). */
  onUseExisting?: (id: string) => void
}

export function CustomerFormDialog({ customer, onClose, onCreated, onUseExisting }: CustomerFormDialogProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [firstName, setFirstName] = useState(customer?.firstName ?? '')
  const [lastName, setLastName] = useState(customer?.lastName ?? '')
  const [email, setEmail] = useState(customer?.email ?? '')
  const [phone, setPhone] = useState(customer?.phone ?? '')
  const [company, setCompany] = useState(customer?.company ?? '')
  const [taxNumber, setTaxNumber] = useState(customer?.taxNumber ?? '')
  const [billing, setBilling] = useState<AddressData>(customer?.billingAddress ?? {})
  const [shipping, setShipping] = useState<AddressData>(customer?.shippingAddress ?? {})
  const [sameAddress, setSameAddress] = useState(false)
  const [notes, setNotes] = useState(customer?.notes ?? '')
  const [error, setError] = useState('')
  const [emailError, setEmailError] = useState('')
  // Existing records that look like the one being created. Shown until the details change; "Create anyway" goes ahead on purpose.
  const [duplicates, setDuplicates] = useState<CustomerDuplicate[]>([])

  function handleSameAddressToggle(checked: boolean) {
    setSameAddress(checked)
    if (checked) setShipping({ ...billing })
    setDuplicates([])
  }

  function handleBillingChange(v: AddressData) {
    setBilling(v)
    if (sameAddress) setShipping({ ...v })
    setDuplicates([])
  }

  function handleSave(createAnyway = false) {
    setError('')
    setEmailError('')
    if (!firstName.trim()) { setError('First name is required'); return }
    // A stored address that was never checked may be saved again unchanged.
    if (email.trim() !== (customer?.email ?? '').trim() && !isAcceptableCustomerEmail(email)) { setEmailError(INVALID_CUSTOMER_EMAIL_ERROR); return }
    startTransition(async () => {
      const input: CustomerInput = {
        firstName,
        lastName: optionalFieldValue(lastName, customer?.lastName),
        email: optionalFieldValue(email, customer?.email), phone: optionalFieldValue(phone, customer?.phone),
        company: optionalFieldValue(company, customer?.company), taxNumber: optionalFieldValue(taxNumber, customer?.taxNumber),
        billingAddress: billing,
        shippingAddress: sameAddress ? billing : shipping,
        notes: optionalFieldValue(notes, customer?.notes),
      }
      if (!customer && !createAnyway) {
        const found = await findCustomerDuplicates(input)
        if (found.length > 0) { setDuplicates(found); return }
      }
      const result: { success: boolean; customer?: CustomerRow; error?: string } = customer ? await updateCustomer(customer.id, input) : await createCustomer(input)
      if (result.success) { router.refresh(); if (result.customer) onCreated?.(result.customer); onClose() }
      else setError(result.error ?? 'Save failed')
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-w-2xl sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{customer ? 'Edit Customer' : 'New Customer'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="customer-first-name">First Name *</Label>
              <Input id="customer-first-name" value={firstName} onChange={(e) => { setFirstName(e.target.value); setDuplicates([]) }} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="customer-last-name">Last Name</Label>
              <Input id="customer-last-name" value={lastName} onChange={(e) => { setLastName(e.target.value); setDuplicates([]) }} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="customer-email">Email</Label>
              <Input
                id="customer-email" type="email" value={email}
                onChange={(e) => { setEmail(e.target.value); setEmailError(''); setDuplicates([]) }}
                aria-invalid={!!emailError} aria-describedby={emailError ? 'customer-email-error' : undefined}
                className="h-9"
              />
              {emailError && <p id="customer-email-error" role="alert" className="text-xs text-destructive">{emailError}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="customer-phone">Phone</Label>
              <Input id="customer-phone" value={phone} onChange={(e) => setPhone(e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="customer-company">Company</Label>
              <Input id="customer-company" value={company} onChange={(e) => setCompany(e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="customer-tax-number">Tax / VAT Number</Label>
              <Input id="customer-tax-number" value={taxNumber} onChange={(e) => setTaxNumber(e.target.value)} placeholder="e.g. GB123456789" className="h-9 font-mono" />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-muted-foreground uppercase mb-2">Billing Address</legend>
              <AddressFields idPrefix="customer-billing" label="Billing" value={billing} onChange={handleBillingChange} />
            </fieldset>
            <fieldset>
              <legend className="text-xs font-medium text-muted-foreground uppercase mb-2">Shipping Address</legend>
              <label className="flex items-center gap-1.5 text-xs cursor-pointer mb-2">
                <input type="checkbox" checked={sameAddress} onChange={(e) => handleSameAddressToggle(e.target.checked)} className="rounded border-input" />
                Same as billing
              </label>
              {sameAddress ? (
                <p className="text-xs text-muted-foreground italic py-2">Using billing address</p>
              ) : (
                <AddressFields idPrefix="customer-shipping" label="Shipping" value={shipping} onChange={(v) => { setShipping(v); setDuplicates([]) }} />
              )}
            </fieldset>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="customer-notes">Notes</Label>
            <Textarea id="customer-notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="text-sm resize-none" />
          </div>
          {duplicates.length > 0 && (
            <div role="alert" className="space-y-2 rounded-md bg-warning-soft text-warning-ink p-3" data-testid="customer-duplicates">
              <p className="font-medium">This customer may already exist. Open the existing record, or create another one anyway.</p>
              <ul className="list-disc pl-5">
                {duplicates.map((d) => (
                  <li key={d.id}>
                    <Link href={`/sales/contacts/${d.id}`} target={onUseExisting ? '_blank' : undefined} className="underline underline-offset-2">{d.fullName}{d.company ? ` (${d.company})` : ''}</Link>
                    {' '}- same {d.matchedOn === 'email' ? 'email' : 'name and postcode'}
                    {!d.active && ' (inactive: reactivate it on the Customers page before an order can use it)'}
                    {onUseExisting && d.active && (
                      <Button type="button" variant="outline" size="sm" className="ml-2 h-7" onClick={() => onUseExisting(d.id)} aria-label={`Use ${d.fullName}`}>Use this customer</Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button onClick={() => handleSave(duplicates.length > 0)} disabled={isPending}>
            {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            {customer ? 'Save Changes' : duplicates.length > 0 ? 'Create anyway' : 'Create Contact'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
