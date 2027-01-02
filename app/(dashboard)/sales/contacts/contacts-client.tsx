'use client'

import { useState, useTransition, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Plus, Pencil, X, Check, Loader2, Search, ShieldAlert, Settings2 } from 'lucide-react'
import { customerListMatches } from '@/lib/domain/lists/directory-search'
import { useSavedColumns } from '@/lib/react/use-saved-columns'
import { SAVED_COLUMNS_KEYS, resolveColumnVisibility } from '@/lib/ui/saved-columns'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { getCustomerIdentity } from '@/app/actions/customer-identity'
import { updateCustomer, importContactsCsv, anonymiseCustomer, type CustomerRow, type AddressData } from '@/app/actions/customers'
import { CsvBar } from '@/components/ui/csv-bar'
import { searchListExport } from '@/lib/domain/lists/list-export'
import { CustomerFormDialog } from './customer-form-dialog'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { formatCountryDisplay } from '@/lib/countries'
import { formatMoney } from '@/lib/utils'
import { receivableBoundPrefix } from '@/lib/domain/sales/derived-figure-bound'
import { ToneBadge } from '@/components/ui/status-badge'

// ---------------------------------------------------------------------------
// Column definitions
// ---------------------------------------------------------------------------

type ColKey = 'name' | 'company' | 'email' | 'phone' | 'taxNumber' | 'billingAddress' | 'shippingAddress' | 'orders' | 'lifetimeValue' | 'currentYearSales' | 'lastOrder' | 'status' | 'created' | 'notes'

const CURRENT_YEAR = new Date().getFullYear()

const ALL_COLUMNS: { key: ColKey; label: string; defaultVisible: boolean; align?: 'right' }[] = [
  { key: 'name', label: 'Name', defaultVisible: true },
  { key: 'company', label: 'Company', defaultVisible: true },
  { key: 'email', label: 'Email', defaultVisible: true },
  { key: 'phone', label: 'Phone', defaultVisible: false },
  { key: 'taxNumber', label: 'Tax Number', defaultVisible: true },
  { key: 'billingAddress', label: 'Billing Address', defaultVisible: true },
  { key: 'shippingAddress', label: 'Shipping Address', defaultVisible: false },
  { key: 'orders', label: 'Orders', defaultVisible: true, align: 'right' },
  { key: 'lifetimeValue', label: 'Lifetime Value', defaultVisible: true, align: 'right' },
  { key: 'currentYearSales', label: `${CURRENT_YEAR} Sales`, defaultVisible: true, align: 'right' },
  { key: 'lastOrder', label: 'Last Order', defaultVisible: false },
  { key: 'status', label: 'Status', defaultVisible: false },
  { key: 'created', label: 'Created', defaultVisible: false },
  { key: 'notes', label: 'Notes', defaultVisible: false },
]


function defaultVisibility(): Record<ColKey, boolean> {
  return Object.fromEntries(ALL_COLUMNS.map((c) => [c.key, c.defaultVisible])) as Record<ColKey, boolean>
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatAddr(a: AddressData | null): string {
  if (!a) return '—'
  return [a.line1, a.line2, a.city, a.postcode, formatCountryDisplay(a.country)].filter(Boolean).join(', ') || '—'
}

// ---------------------------------------------------------------------------
// GDPR Dialog
// ---------------------------------------------------------------------------

function GdprDialog({ customer, onClose }: { customer: CustomerRow; onClose: () => void }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState('')
  const [warning, setWarning] = useState('')
  // The records of the person this erasure will cover are loaded when the dialog opens, shown, and SENT BACK with the request: the server refuses if they changed.
  const [members, setMembers] = useState<Array<{ id: string; fullName: string; email: string | null }> | null>(null)
  useEffect(() => {
    let cancelled = false
    void getCustomerIdentity(customer.id).then((identity) => {
      if (cancelled) return
      if (!identity) { setError('Customer not found'); return }
      setMembers(identity.members.filter((m) => !m.anonymised).map((m) => ({ id: m.id, fullName: m.fullName, email: m.email })))
    }).catch(() => { if (!cancelled) setError('Could not load the records of this person. Close and try again.') })
    return () => { cancelled = true }
  }, [customer.id])

  const expectedName = customer.fullName
  const canConfirm = confirmation === expectedName && members !== null

  function handleAnonymise() {
    if (!members) return
    setError('')
    startTransition(async () => {
      const result = await anonymiseCustomer(customer.id, members.map((m) => m.id))
      if (result.success) {
        router.refresh()
        // An erasure that left open warehouse orders says so here, and stays open until the operator has read it.
        if (result.warning) setWarning(result.warning)
        else onClose()
      } else setError(result.error ?? 'Anonymisation failed')
    })
  }

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-destructive" />
            GDPR Anonymise Customer
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <p className="text-muted-foreground">
            This will permanently anonymise all personal data for <strong>{customer.fullName}</strong>.
            This action cannot be undone. Existing invoice PDFs will not be affected. If this person has a storefront account or orders and the storefront erasure request is switched on (Sync settings), clicking Anonymise also confirms a WooCommerce erasure request for them (no email is sent to the customer); if the storefront does not complete it, nothing is erased here and you can click Anonymise again.
          </p>
          <p className="text-muted-foreground">
            The following data will be cleared: name, email, phone, company, tax number, billing/shipping addresses, notes, and all linked order customer details.
          </p>
          {members && members.length > 1 && (
            <div role="note" className="space-y-1.5 rounded-md border border-destructive/40 p-3" data-testid="gdpr-cluster-members">
              <p className="text-sm font-medium text-destructive">
                This customer is merged with {members.length - 1} other record{members.length - 1 === 1 ? '' : 's'} (the same person). All {members.length} records and their orders will be anonymised:
              </p>
              <ul className="list-disc pl-5 text-sm">
                {members.map((m) => (
                  <li key={m.id}>{m.fullName || m.id}{m.email ? <span className="text-muted-foreground"> ({m.email})</span> : null}{m.id === customer.id ? <span className="text-muted-foreground"> (this record)</span> : null}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="space-y-1.5">
            <Label className="text-xs">Type <strong>{expectedName}</strong> to confirm</Label>
            <Input
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              placeholder={expectedName}
              className="h-9"
            />
          </div>
          {error && <p className="text-destructive text-sm">{error}</p>}
          {warning && <p role="alert" className="text-sm font-medium text-warning-ink">{warning}</p>}
        </div>
        <DialogFooter>
          {warning ? <Button onClick={onClose}>Close</Button> : (<>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button variant="destructive" onClick={handleAnonymise} disabled={isPending || !canConfirm}>
            {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Anonymise
          </Button>
          </>)}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------

type Props = { initialCustomers: CustomerRow[]; initialSearch?: string; savedColumns?: string | null }

export function ContactsClient({ initialCustomers, initialSearch = '', savedColumns = null }: Props) {
  const baseCurrency = useBaseCurrency()
  const formatDateTime = useFormatDateTime()
  const fmtDate = (iso: string | null) => (iso ? formatDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric' }) : '—')
  const fmtBase = (value: number) => formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition)
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [editing, setEditing] = useState<CustomerRow | null | undefined>(undefined)
  const [gdprTarget, setGdprTarget] = useState<CustomerRow | undefined>(undefined)
  const [search, setSearch] = useState(initialSearch)

  // Column visibility
  const [storedCols, saveCols] = useSavedColumns(SAVED_COLUMNS_KEYS.customers, savedColumns)
  const visible = resolveColumnVisibility(defaultVisibility(), storedCols)
  const [pickerOpen, setPickerOpen] = useState(false)
  const pickerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function handler(e: MouseEvent) {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) setPickerOpen(false)
    }
    if (pickerOpen) document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [pickerOpen])

  function toggleCol(key: ColKey, value: boolean) {
    saveCols({ ...visible, [key]: value })
  }

  const visibleCols = ALL_COLUMNS.filter((c) => visible[c.key])

  const filtered = initialCustomers.filter((c) => customerListMatches(c, search))

  const active = filtered.filter((c) => c.active)
  const inactive = filtered.filter((c) => !c.active)
  const csv = searchListExport('/api/export/contacts', search)

  function handleToggle(c: CustomerRow) {
    startTransition(async () => {
      await updateCustomer(c.id, { active: !c.active })
      router.refresh()
    })
  }

  function renderCell(c: CustomerRow, key: ColKey) {
    switch (key) {
      case 'name':
        return (
          <>
            <Link href={`/sales/contacts/${c.id}`} className="text-primary hover:underline">
              {c.fullName}
            </Link>
            {c.gdprAnonymisedAt && (
              <ToneBadge tone="warning" size="sm" icon={ShieldAlert} className="ml-2">
                GDPR
              </ToneBadge>
            )}
          </>
        )
      case 'company': return c.company ?? '—'
      case 'email': return c.email ?? '—'
      case 'phone': return c.phone ?? '—'
      case 'taxNumber': return c.taxNumber ? <span className="font-mono">{c.taxNumber}</span> : '—'
      case 'billingAddress': return formatAddr(c.billingAddress)
      case 'shippingAddress': return formatAddr(c.shippingAddress)
      case 'orders': return c.orderCount
      case 'lifetimeValue': return c.lifetimeValueBase > 0 ? `${c.lifetimeValueIndeterminate ? '≈ ' : c.lifetimeValueUpperBound ? '≤ ' : ''}${fmtBase(c.lifetimeValueBase)}` : '—'
      case 'currentYearSales': return c.currentYearSalesBase > 0 ? `${receivableBoundPrefix(c.currentYearSalesBound)}${fmtBase(c.currentYearSalesBase)}` : '—'
      case 'lastOrder': return fmtDate(c.lastOrderAt)
      case 'status':
        return (
          <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium border ${
            c.active
              ? 'bg-green-100 text-green-800 border-green-200 dark:bg-green-900 dark:text-green-200'
              : 'bg-muted text-muted-foreground border-border'
          }`}>
            {c.active ? 'Active' : 'Inactive'}
          </span>
        )
      case 'created': return fmtDate(c.createdAt)
      case 'notes': return c.notes ? <span className="truncate max-w-40 block">{c.notes}</span> : '—'
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end">
        <div className="flex items-center gap-2">
          <CsvBar exportUrl={csv.exportUrl} exportLabel={csv.filtered ? 'Export filtered CSV (active only)' : undefined} templateUrl="/api/export/contacts?template=1" importAction={importContactsCsv} />
          <Button size="sm" onClick={() => setEditing(null)}>
            <Plus className="h-4 w-4 mr-1" />New Customer
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-48 max-w-xs">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Search customers…" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-8 h-8 text-sm" />
        </div>
        <div className="relative" ref={pickerRef}>
          <Button variant="outline" size="sm" className="h-8" onClick={() => setPickerOpen((o) => !o)} title="Column settings">
            <Settings2 className="h-4 w-4" />
          </Button>
          {pickerOpen && (
            <div className="absolute right-0 top-full mt-1 z-50 w-[calc(100vw-2rem)] sm:w-52 rounded-md border border-border bg-popover shadow-md p-2 space-y-1">
              {ALL_COLUMNS.map((col) => (
                <label key={col.key} className="flex items-center gap-2 px-1 py-0.5 text-sm cursor-pointer hover:bg-accent rounded">
                  <input
                    type="checkbox"
                    checked={!!visible[col.key]}
                    onChange={(e) => toggleCol(col.key, e.target.checked)}
                    className="h-3.5 w-3.5 accent-primary"
                  />
                  {col.label}
                </label>
              ))}
            </div>
          )}
        </div>
      </div>

      {filtered.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-8">No customers found.</p>
      ) : (
        <Table containerClassName="rounded-md border max-h-[calc(100vh-16rem)]" className="min-w-[700px]">
          <TableHeader className="bg-muted/50">
            <TableRow>
              {visibleCols.map((col) => (
                <TableHead key={col.key} className={`px-4 text-xs${col.align === 'right' ? ' text-right' : ''}`}>
                  {col.label}
                </TableHead>
              ))}
              <TableHead className="w-16"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {[...active, ...inactive].map((c) => (
              <TableRow key={c.id} className={!c.active ? 'bg-muted/50 text-muted-foreground' : ''}>
                {visibleCols.map((col) => (
                  <TableCell
                    key={col.key}
                    className={`px-4${col.align === 'right' ? ' text-right tabular-nums' : ''} text-xs${col.key === 'name' ? ' font-medium' : ' text-muted-foreground'}${col.key === 'billingAddress' || col.key === 'shippingAddress' ? ' truncate max-w-40' : ''}`}
                  >
                    {renderCell(c, col.key)}
                  </TableCell>
                ))}
                <TableCell className="px-4">
                  <div className="flex items-center gap-1 justify-end">
                    <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => setEditing(c)} aria-label={`Edit ${c.fullName}`} title={`Edit ${c.fullName}`}>
                      <Pencil className="h-3 w-3" />
                    </Button>
                    <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => handleToggle(c)} disabled={isPending} aria-label={`${c.active ? 'Deactivate' : 'Reactivate'} ${c.fullName}`} title={`${c.active ? 'Deactivate' : 'Reactivate'} ${c.fullName}`}>
                      {c.active ? <X className="h-3 w-3 text-muted-foreground" /> : <Check className="h-3 w-3 text-muted-foreground" />}
                    </Button>
                    {!c.gdprAnonymisedAt && (
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => setGdprTarget(c)} title="GDPR Anonymise" aria-label={`GDPR anonymise ${c.fullName}`}>
                        <ShieldAlert className="h-3 w-3 text-muted-foreground" />
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {editing !== undefined && <CustomerFormDialog customer={editing} onClose={() => setEditing(undefined)} />}
      {gdprTarget && <GdprDialog customer={gdprTarget} onClose={() => setGdprTarget(undefined)} />}
    </div>
  )
}
