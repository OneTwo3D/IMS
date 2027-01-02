import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { ChevronLeft } from 'lucide-react'
import { getPurchaseOrder, getSupplierLastPrices } from '@/app/actions/purchase-orders'
import { getRejectedAccountingDocumentUpdateWarnings } from '@/app/actions/accounting-sync'
import { getPoShortClosingView } from '@/app/actions/po-short-closing'
import { getWmsPurchaseOrderAsnState } from '@/app/actions/wms-asn'
import { unsupportedWmsAsnState } from '@/lib/connectors/wms/asn-types'
import { getSuppliers } from '@/app/actions/suppliers'
import { getPickerProductsByIds } from '@/app/actions/product-picker'
import { getWarehouses } from '@/app/actions/stock'
import { getCurrencies } from '@/app/actions/currencies'
import { getTaxRates, getPurchaseUnits, getSetting } from '@/app/actions/settings'
import { getOrganisation } from '@/app/actions/company'
import { getAccountingSettings } from '@/lib/accounting'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { DEFAULT_CARRIERS } from '@/lib/tracking'
import { computePurchaseOrderOverBilling } from '@/lib/domain/purchasing/purchasing-reversal-alerts'
import { computePrepaidReconciliation } from '@/lib/domain/purchasing/prepaid-reconciliation'
import { getSession } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { documentDeleteUiStates } from '@/lib/domain/accounting/document-delete-service'
import { isPurchaseOrderEmailEnabled } from '@/lib/purchase-order-email'
import { listOrderAttachments, canEditOrderAttachments, canViewOrderAttachments, visibleOrderAttachmentCategories, uploadableOrderAttachmentCategories } from '@/lib/domain/order-attachments'
import { OrderAttachmentsCard } from '@/components/orders/order-attachments-card'
import { getPurchaseOrderPegs } from '@/app/actions/pegging'
import { PoPegsCard } from '@/components/sales/po-pegs-card'
import { PoDetailClient } from './po-detail-client'
import { PoPrepaymentFxCard } from './po-prepayment-fx-card'
import { db } from '@/lib/db'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { isPurchaseEventFxEnabled } from '@/lib/domain/purchasing/purchase-event-fx-settings'
import { getPurchaseOrderFxView } from '@/lib/domain/purchasing/purchase-receipt-fx'
import { stockUnitsForeign } from '@/lib/domain/purchasing/purchase-bill-fx'
import { readSavedColumns } from '@/lib/ui/saved-columns-server'
import { SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'

export const metadata: Metadata = { title: 'Purchase Order' }

type Props = { params: Promise<{ id: string }> }

export default async function PurchaseOrderDetailPage({ params }: Props) {
  const { id } = await params
  const session = await getSession()
  const showMargin = !!session && hasPermission(session.user.role, 'inventory.prices')
  const [po, suppliers, warehouses, currencies, taxRates, purchaseUnits, billUrlTemplate, organisation, carriersJson, accountingSettings, accountingAvailable, wmsAsnState, poEmailEnabled] = await Promise.all([
    getPurchaseOrder(id),
    getSuppliers(),
    getWarehouses(),
    getCurrencies(true),
    getTaxRates(),
    getPurchaseUnits(),
    getSetting('accounting_bill_url_template'),
    getOrganisation(),
    getSetting('shipping_carriers'),
    getAccountingSettings(),
    isIntegrationPluginEnabled('xero'),
    // The ASN read needs `sync`, which Warehouse and Read-only lack: calling it unguarded threw and broke the whole page for them. Without it the order simply shows no ASN controls.
    session && hasPermission(session.user.role, 'sync') ? getWmsPurchaseOrderAsnState(id) : Promise.resolve(unsupportedWmsAsnState(null)),
    isPurchaseOrderEmailEnabled(),
  ])

  if (!po) notFound()
  const pegs = await getPurchaseOrderPegs(id)
  const shortClosing = await getPoShortClosingView(id)
  const pegLineLabels = Object.fromEntries(po.lines.map((l) => [l.id, l.sku]))
  // Supplier SKU per product from the existing supplier-product mapping (the loader the PO form uses); a failed read leaves the column empty rather than breaking the page.
  const supplierSkus: Record<string, string | null> = {}
  try {
    for (const [productId, row] of Object.entries(await getSupplierLastPrices(po.supplierId))) supplierSkus[productId] = row.supplierSku
  } catch { /* column stays empty */ }
  const rejectedAccountingSyncs = await getRejectedAccountingDocumentUpdateWarnings([
    { referenceType: 'PurchaseOrder', referenceId: id },
    ...po.invoices.map((invoice) => ({ referenceType: 'PurchaseInvoice', referenceId: invoice.id })),
  ])

  // o3d-ngmt.21: the Delete control for each synced bill — only for a user who may edit bills, with the switch on, and for a bill that reached Xero.
  const billDeleteStates = await documentDeleteUiStates('PURCHASE_BILL', po.invoices.map((invoice) => invoice.id), !!session && hasPermission(session.user.role, 'purchasing.invoice'))
  let carriers: string[] = DEFAULT_CARRIERS
  try { if (carriersJson) carriers = JSON.parse(carriersJson) } catch { /* empty */ }

  // audit-C4: surface bills that are over-billed relative to the quantity kept
  // after returns, so finance can raise a supplier credit.
  const overBilling = computePurchaseOrderOverBilling({
    lines: po.lines.map((l) => ({ id: l.id, productId: l.productId, sku: l.sku, qtyReceived: l.qtyReceived, qtyReturned: l.qtyReturned, qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced, qtyClosedShort: l.qtyClosedShort, qtyClosedBilled: l.qtyClosedBilled, qtyCredited: l.qtyCredited })),
    invoices: po.invoices.map((inv) => ({ id: inv.id, invoiceNumber: inv.invoiceNumber, totalBase: inv.totalBase, lines: inv.lines.map((il) => ({ poLineId: il.poLineId, qtyBilled: il.qtyBilled, totalBase: il.totalBase })) })),
  })

  // audit-C1b: prepaid suppliers can be billed beyond what arrives (the deposit
  // was deliberate, so three-way-match is off) — surface a read-time soft
  // reconciliation banner when billed > received, whether or not the supplier is
  // still marked prepaid.
  // Only reconcile once receipt is effectively done — otherwise a still-arriving
  // PO would alarm mid-delivery. (Receipt-complete / post-receipt statuses.)
  const PREPAID_RECONCILE_STATUSES = ['RECEIVED', 'INVOICED', 'PARTIALLY_RETURNED', 'RETURNED', 'CLOSED']
  const prepaidReconciliation = computePrepaidReconciliation({
    isPrepaidSupplier: po.supplierPrepaid,
    lines: (PREPAID_RECONCILE_STATUSES.includes(po.status) ? po.lines : []).map((l) => ({ id: l.id, productId: l.productId, sku: l.sku, qtyReceived: l.qtyReceived, qtyReturned: l.qtyReturned, qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced, qtyClosedShort: l.qtyClosedShort, qtyClosedBilled: l.qtyClosedBilled })),
    invoices: po.invoices.map((inv) => ({ lines: inv.lines.map((il) => ({ poLineId: il.poLineId, qtyBilled: il.qtyBilled, totalBase: il.totalBase })) })),
  })

  // Supporting documents: receiving paperwork (packing list, delivery note, certificate) is listed for every purchasing viewer; priced documents (supplier quote, pro-forma, other) only for a role that holds the purchase-price permission. The routes re-check each row's category.
  const canViewAttachments = !!session && canViewOrderAttachments(session.user.role, 'purchase')
  const attachments = canViewAttachments ? await listOrderAttachments('purchase', id, { categories: visibleOrderAttachmentCategories(session.user.role, 'purchase') }) : []
  const canEditAttachments = !!session && canEditOrderAttachments(session.user.role, 'purchase')

  // Per-event FX rates for purchasing (o3d-hqvrp.51): the Xero prepayment rate card, only while the switch is on and for a foreign order.
  const baseCurrency = await getBaseCurrencyCode()
  const showPrepaymentFx = po.currency.toUpperCase() !== baseCurrency.toUpperCase() && await isPurchaseEventFxEnabled(db)
  const prepaymentFxFull = showPrepaymentFx ? await getPurchaseOrderFxView(id) : null
  // The locked prepayment's TOTAL is a supplier payment amount: withheld here, on the server, without inventory.prices (the rate and receipts stay).
  const prepaymentFx = prepaymentFxFull && !showMargin && prepaymentFxFull.lock ? { ...prepaymentFxFull, lock: { ...prepaymentFxFull.lock, prepaymentTotal: '' } } : prepaymentFxFull
  // Per-event FX (step 3b): a new bill's lines are prefilled at the PO goods unit cost after the header discount (the price its stock part is billed
  // at), so a bill keyed as prefilled carries no price variance equal to the discount.
  const billUnitPrefillForeign = showPrepaymentFx
    ? Object.fromEntries([...stockUnitsForeign({ subtotalForeign: po.subtotalForeign, lines: po.lines.map((l) => ({ id: l.id, unitCostForeign: l.unitCostForeign, totalForeign: l.totalForeign })) })]
      .map(([lineId, unit]) => [lineId, unit.toNumber()]))
    : undefined

  // Only the products on this order's lines are read (the edit dialog takes each line's tax category from them); the dialog's
  // product search runs on the server as the user types.
  const { products: lineProducts } = await getPickerProductsByIds({ ids: po.lines.map((l) => l.productId), withFigures: false })

  return (
    // On a phone the order's next action is fixed to the bottom of the screen: the padding keeps it off the last card.
    <div className="space-y-4 max-sm:pb-20">
      <div className="flex items-center gap-2">
        <Link aria-label="Back to purchase orders" href="/purchase-orders" className="text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-4 w-4" />
        </Link>
        <h1 className="text-2xl font-semibold font-mono">{po.reference}</h1>
      </div>
      <PoDetailClient po={po} shortClosing={shortClosing} suppliers={suppliers} lineProducts={lineProducts} warehouses={warehouses} currencies={currencies} taxRates={taxRates} purchaseUnits={purchaseUnits} carriers={carriers} companyHomeCountry={organisation?.country ?? null} showMargin={showMargin} accountingAvailable={accountingAvailable} accountingBillUrlTemplate={billUrlTemplate ?? accountingSettings.billUrlTemplate} wmsAsnState={wmsAsnState} rejectedAccountingSyncs={rejectedAccountingSyncs} overBilling={overBilling} prepaidReconciliation={prepaidReconciliation} poEmailEnabled={poEmailEnabled} supplierSkus={supplierSkus} canEditLineNotes={!!session && hasPermission(session.user.role, 'purchasing.create')} canListSupplierReturns={!!session && hasPermission(session.user.role, 'purchasing.receive')} canApprove={!!session && hasPermission(session.user.role, 'purchasing.approve')} canCreate={!!session && hasPermission(session.user.role, 'purchasing.create')} canInvoice={!!session && hasPermission(session.user.role, 'purchasing.invoice')} isAdmin={session?.user.role === 'ADMIN'} canReceive={!!session && hasPermission(session.user.role, 'purchasing.receive')} currentUserId={session?.user.id} billDeleteStates={billDeleteStates} billUnitPrefillForeign={billUnitPrefillForeign} savedColumns={await readSavedColumns(SAVED_COLUMNS_KEYS.purchaseOrderLines)} />
      {/* Same readable width as the text blocks above; the order lines are what use the full width. */}
      <div className="max-w-6xl space-y-4">
        {showPrepaymentFx && (
          <PoPrepaymentFxCard poId={po.id} poReference={po.reference} currency={po.currency} baseCurrency={baseCurrency} fx={prepaymentFx} canRead={!!session && hasPermission(session.user.role, 'purchasing.invoice')} />
        )}
        <PoPegsCard pegs={pegs} lineLabels={pegLineLabels} />
        {canViewAttachments && (
          <OrderAttachmentsCard kind="purchase" orderId={po.id} attachments={attachments} canEdit={canEditAttachments} uploadCategories={session ? uploadableOrderAttachmentCategories(session.user.role, 'purchase') : []} />
        )}
      </div>
    </div>
  )
}
