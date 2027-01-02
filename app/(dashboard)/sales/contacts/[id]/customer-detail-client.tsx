'use client'

import { useEffect, useState, useTransition } from 'react'
import { getErasureResumeListsAction } from '@/app/actions/customer-identity'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { ShieldAlert, Mail, Phone, Building2, FileText, MapPin, Loader2, Pencil, Plus, Ellipsis } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { CustomerFormDialog } from '../customer-form-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { anonymiseCustomer, type CustomerDetail, type AddressData } from '@/app/actions/customers'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { formatCountryDisplay } from '@/lib/countries'
import { formatInCurrency, type CurrencySymbol } from '@/lib/order-money'
import { formatMoney } from '@/lib/utils'
import { StatusBadge } from '@/components/ui/status-badge'
import { resumeAnonymiseAllowed, type ResumeLists, type ResumePreviewState } from '@/lib/domain/erasure/resume-preview-state'
import { ErasureResumeLists } from './erasure-resume-lists'
import { receivableBoundPrefix } from '@/lib/domain/sales/derived-figure-bound'



function formatAddr(a: AddressData | null): string {
  if (!a) return '—'
  return [a.line1, a.line2, a.city, a.county, a.postcode, formatCountryDisplay(a.country)].filter(Boolean).join(', ') || '—'
}

export type ClusterMemberView = { id: string; fullName: string; email: string | null; anonymised?: boolean }

function GdprDialog({ customer, clusterMembers: allMembers, resumeLists: pageLists, onClose }: { customer: CustomerDetail; clusterMembers: ClusterMemberView[]; resumeLists: ResumeLists | null; onClose: () => void }) {
  // Only LIVE members are shown and sent: the server's cluster never contains an erased record, so sending one would be refused every time.
  const clusterMembers = allMembers.filter((m) => !m.anonymised)
  // The page's lists have no `joined` (the resume's check is too slow for a page load): the dialog asks for the full ones when it opens. Anonymise stays off until they have loaded;
  // a failed check never falls back to the page's lists (the resume could erase records the operator was never shown): it shows an error and offers a retry.
  const [preview, setPreview] = useState<ResumePreviewState>(pageLists ? { status: 'loading' } : { status: 'none' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!pageLists) return
    let live = true
    getErasureResumeListsAction(customer.id).then(
      (r) => { if (live) setPreview(r.open ? { status: 'ready', lists: r.lists } : { status: 'none' }) },
      () => { if (live) setPreview({ status: 'error' }) },
    )
    return () => { live = false }
  }, [customer.id, pageLists, attempt])
  const resumeLists = preview.status === 'ready' ? preview.lists : null
  const listsLoading = preview.status === 'loading'
  const anonymiseAllowed = resumeAnonymiseAllowed(preview)
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState('')
  const [warning, setWarning] = useState('')

  const expectedName = customer.fullName
  const canConfirm = confirmation === expectedName

  function handleAnonymise() {
    setError('')
    startTransition(async () => {
      // The ids the operator is shown are sent back, ALWAYS (a page that shows one record sends that one id): a server snapshot that differs (a merge or unmerge since this page opened) is refused, not erased.
      const result = await anonymiseCustomer(customer.id, clusterMembers.some((m) => m.id === customer.id) ? clusterMembers.map((m) => m.id) : [customer.id, ...clusterMembers.map((m) => m.id)])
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
          {preview.status === 'error' && (
            <div role="alert" className="space-y-2 rounded-md border border-destructive/40 p-3" data-testid="gdpr-resume-error">
              <p className="text-sm font-medium text-destructive">Couldn&apos;t check who a resume would erase. Anonymise is off until this works.</p>
              <Button type="button" variant="outline" size="sm" onClick={() => { setPreview({ status: 'loading' }); setAttempt((n) => n + 1) }}>Try again</Button>
            </div>
          )}
          {listsLoading && <p className="text-sm text-muted-foreground" data-testid="gdpr-resume-loading">Checking who a resume would erase...</p>}
          {resumeLists && <ErasureResumeLists lists={resumeLists} currentId={customer.id} />}
          {!pageLists && clusterMembers.length > 1 && (
            <div role="note" className="space-y-1.5 rounded-md border border-destructive/40 p-3" data-testid="gdpr-cluster-members">
              <p className="text-sm font-medium text-destructive">
                This customer is merged with {clusterMembers.length - 1} other record{clusterMembers.length - 1 === 1 ? '' : 's'} (the same person). All {clusterMembers.length} records and their orders will be anonymised:
              </p>
              <ul className="list-disc pl-5 text-sm">
                {clusterMembers.map((m) => (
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
          <Button variant="destructive" onClick={handleAnonymise} disabled={isPending || !canConfirm || !anonymiseAllowed}>
            {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Anonymise
          </Button>
          </>)}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

type Props = { customer: CustomerDetail; clusterMembers?: ClusterMemberView[]; /** What an open erasure of this person will and will not erase; null when none is open. */ resumeLists?: ResumeLists | null; /** The user holds sales.create: offer Edit and New order. */ canEdit?: boolean; /** Symbols for orders not in the base currency. */ currencies?: CurrencySymbol[] }

export function CustomerDetailClient({ customer, clusterMembers = [], resumeLists = null, canEdit = false, currencies }: Props) {
  const baseCurrency = useBaseCurrency()
  const formatDateTime = useFormatDateTime()
  const fmtDate = (iso: string) => formatDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric' })
  const fmtBase = (value: number) => formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition)
  const [showGdpr, setShowGdpr] = useState(false)
  const [editing, setEditing] = useState(false)

  const currentYear = new Date().getFullYear()
  const recentYears = [currentYear, currentYear - 1, currentYear - 2].map(String)

  return (
    <div className="space-y-6 max-w-5xl">
      {/* Customer Info + Turnover */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Contact details */}
        <Card className="p-5 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 className="text-sm font-semibold">Contact Details</h2>
            {!customer.gdprAnonymisedAt && (
              <div className="flex items-center gap-2">
                {canEdit && (
                  <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setEditing(true)}>
                    <Pencil className="h-3.5 w-3.5 mr-1" />Edit
                  </Button>
                )}
                {/* An order can only be started for an active customer: the order form does not offer the others. */}
                {canEdit && customer.active && (
                  <Link href={`/sales?newOrderFor=${customer.id}`} className={buttonVariants({ size: 'sm', className: 'h-7 text-xs' })}>
                    <Plus className="h-3.5 w-3.5 mr-1" />New order
                  </Link>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label="More actions" />}>
                    <Ellipsis className="h-4 w-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-52">
                    <DropdownMenuItem className="text-destructive" onClick={() => setShowGdpr(true)}>
                      <ShieldAlert className="h-3.5 w-3.5 mr-2" />GDPR Anonymise
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </div>
          {customer.gdprAnonymisedAt && (
            <div className="flex items-center gap-2 text-warning-ink bg-warning-soft rounded px-3 py-2 mb-3 text-xs font-medium">
              <ShieldAlert className="h-4 w-4" />
              GDPR anonymised on {fmtDate(customer.gdprAnonymisedAt)}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-2 gap-x-6 text-sm">
            {customer.email && (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Mail className="h-3.5 w-3.5 shrink-0" />
                <a href={`mailto:${customer.email}`} className="text-primary underline underline-offset-2 break-all">{customer.email}</a>
              </div>
            )}
            {customer.phone && (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Phone className="h-3.5 w-3.5 shrink-0" />
                <a href={`tel:${customer.phone.replace(/\s+/g, '')}`} className="text-primary underline underline-offset-2">{customer.phone}</a>
              </div>
            )}
            {customer.company && (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Building2 className="h-3.5 w-3.5 shrink-0" />
                <span>{customer.company}</span>
              </div>
            )}
            {customer.taxNumber && (
              <div className="flex items-center gap-2 text-muted-foreground">
                <FileText className="h-3.5 w-3.5 shrink-0" />
                <span className="font-mono">{customer.taxNumber}</span>
              </div>
            )}
            <div className="flex items-start gap-2 text-muted-foreground sm:col-span-2">
              <MapPin aria-hidden="true" className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span><span className="text-xs">Billing address: </span>{formatAddr(customer.billingAddress)}</span>
            </div>
            <div className="flex items-start gap-2 text-muted-foreground sm:col-span-2">
              <MapPin aria-hidden="true" className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span><span className="text-xs">Shipping address: </span>{formatAddr(customer.shippingAddress)}</span>
            </div>
          </div>
          {customer.notes && (
            <p className="mt-3 text-xs text-muted-foreground border-t pt-2">{customer.notes}</p>
          )}
          <div className="mt-3 flex items-center gap-3 text-xs">
            <span className={customer.active ? 'text-green-600' : 'text-muted-foreground'}>
              {customer.active ? 'Active' : 'Inactive'}
            </span>
            <span className="text-muted-foreground">{customer.orderCount} order{customer.orderCount !== 1 ? 's' : ''}</span>
          </div>
        </Card>

        {/* Turnover */}
        <Card className="p-5">
          <h2 className="text-sm font-semibold mb-3" title="Invoiced orders only (cancelled, draft and un-invoiced orders excluded), refunds netted">Invoiced turnover ({baseCurrency.code})</h2>
          <div className="space-y-2">
            <div className="flex justify-between items-baseline">
              <span className="text-xs text-muted-foreground">All time</span>
              <span className="text-lg font-semibold tabular-nums">{customer.lifetimeValueIndeterminate ? '≈ ' : customer.lifetimeValueUpperBound ? '≤ ' : ''}{fmtBase(customer.totalTurnoverBase)}</span>
            </div>
            <div className="border-t pt-2 space-y-1">
              {recentYears.map((year) => (
                <div key={year} className="flex justify-between items-baseline">
                  <span className="text-xs text-muted-foreground">{year}</span>
                  <span className="text-sm font-medium tabular-nums">{receivableBoundPrefix(customer.annualTurnoverBound[year] ?? 'exact')}{fmtBase(customer.annualTurnoverBase[year] ?? 0)}</span>
                </div>
              ))}
            </div>
          </div>
        </Card>
      </div>

      {/* Orders */}
      <Card className="p-5">
        <h2 className="text-sm font-semibold mb-3">Orders ({customer.orders.length})</h2>
        {customer.orders.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">No orders for this customer.</p>
        ) : (
          <Table className="min-w-[600px]">
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead className="px-4 text-xs">Order</TableHead>
                <TableHead className="px-4 text-xs">Date</TableHead>
                <TableHead className="px-4 text-xs">Status</TableHead>
                <TableHead className="px-4 text-xs text-right">Lines</TableHead>
                <TableHead className="px-4 text-xs text-right">Total</TableHead>
                <TableHead className="px-4 text-xs text-right">{baseCurrency.code}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {customer.orders.map((o) => (
                <TableRow key={o.id}>
                  <TableCell className="px-4 font-medium">
                    <Link href={`/sales/${o.id}`} className="text-primary hover:underline">
                      {o.orderNumber}
                    </Link>
                  </TableCell>
                  <TableCell className="px-4 text-muted-foreground text-xs">{fmtDate(o.createdAt)}</TableCell>
                  <TableCell className="px-4">
                    <StatusBadge domain="salesOrder" status={o.status} size="sm" />
                    {o.refundStatus !== 'NONE' && (
                      <StatusBadge domain="refund" status={o.refundStatus} size="sm" className="ml-1" />
                    )}
                  </TableCell>
                  <TableCell className="px-4 text-right text-xs tabular-nums">{o.lineCount}</TableCell>
                  <TableCell className="px-4 text-right text-xs tabular-nums">
                    {o.currency !== baseCurrency.code ? formatInCurrency(o.totalForeign, o.currency, currencies) : fmtBase(o.totalForeign)}
                  </TableCell>
                  <TableCell className="px-4 text-right text-xs tabular-nums font-medium">{fmtBase(o.totalBase)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      {editing && <CustomerFormDialog customer={customer} onClose={() => setEditing(false)} />}
      {showGdpr && <GdprDialog customer={customer} clusterMembers={clusterMembers} resumeLists={resumeLists} onClose={() => setShowGdpr(false)} />}
    </div>
  )
}
