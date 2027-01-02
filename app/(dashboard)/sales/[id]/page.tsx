import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { ChevronLeft } from 'lucide-react'
import { getReturnExchangeOffer, getSalesOrder } from '@/app/actions/sales'
import { getReturnReasons } from '@/app/actions/return-reasons'
import { getWarehouses, getScopedStockLevelMap, getAvgCogsMap } from '@/app/actions/stock'
import { getCurrencies } from '@/app/actions/currencies'
import { getSetting, getTaxRates, getUsers } from '@/app/actions/settings'
import { getPickerProductsByIds } from '@/app/actions/product-picker'
import { getCustomers } from '@/app/actions/customers'
import { getOrganisation } from '@/app/actions/company'
import { getAllocatableWarehouseIds, getOrderAllocations, getOrderFulfillmentRequirements, getOrderShipments } from '@/app/actions/allocation'
import { getRejectedAccountingDocumentUpdateWarnings } from '@/app/actions/accounting-sync'
import { getAccountingSettings } from '@/lib/accounting'
import { isSalesQuoteEmailEnabled } from '@/lib/sales-quote-email'
import { DEFAULT_CARRIERS } from '@/lib/tracking'
import { getSalesOrderAdminLinks } from '@/lib/shopping'
import { getWmsOrderStatusForSalesOrder } from '@/app/actions/wms-order-status'
import { getWmsOrderPushStateForSalesOrder } from '@/app/actions/wms-order-push'
import { getMergeCandidateForSalesOrder, getMergeHoldForSalesOrder } from '@/app/actions/wms-merge-candidates'
import { getShopRefundDueForSalesOrder } from '@/app/actions/shop-refund-tasks'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { requireAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { documentDeleteUiStates } from '@/lib/domain/accounting/document-delete-service'
import { getCustomFieldCardData } from '@/app/actions/custom-fields'
import { CustomFieldsCard } from '@/components/custom-fields/custom-fields-card'
import { resolveSalesOrderEditOffer } from '@/lib/domain/sales/order-edit-affordance'
import { shouldWarnPaidWithoutInvoice } from '@/lib/domain/sales/paid-without-invoice'
import { listOrderAttachments, canEditOrderAttachments, canViewOrderAttachments } from '@/lib/domain/order-attachments'
import { OrderAttachmentsCard } from '@/components/orders/order-attachments-card'
import { getSalesOrderPegs } from '@/app/actions/pegging'
import { ReturnCasesCard } from '@/components/returns/return-cases-card'
import { ShopRefundsCard } from '@/components/sales/shop-refunds-card'
import { SoDetailClient } from './so-detail-client'
import { VerifyAbsentCard } from './verify-absent-card'
import { getVerifyAbsentCandidates } from '@/lib/domain/accounting/verify-absent-candidates'
import { VERIFY_ABSENT_ROLES } from '@/lib/domain/accounting/verify-absent'

export const metadata: Metadata = { title: 'Sales Order' }

type Props = { params: Promise<{ id: string }> }

export default async function SalesOrderDetailPage({ params }: Props) {
  const { id } = await params
  const [session, so, warehouses, currencies, externalOrderLinks, allocations, shipments, fulfillmentRequirements, carriersJson, deliveryTrackingEnabled, invoiceUrlTemplate, accountingSettings, accountingAvailable, rejectedAccountingSyncs, invoiceTrigger, wmsOrderStatus, wmsPushState, mergeCandidate, returnReasons, shopRefundDue, mergeHold, returnConditionCheckSetting, returnsInTransitSetting, allocatableWarehouseIds] = await Promise.all([
    requireAuth(),
    getSalesOrder(id),
    getWarehouses(),
    getCurrencies(true),
    getSalesOrderAdminLinks(id),
    getOrderAllocations(id),
    getOrderShipments(id),
    getOrderFulfillmentRequirements(id),
    getSetting('shipping_carriers'),
    getSetting('delivery_tracking_enabled'),
    getSetting('accounting_invoice_url_template'),
    getAccountingSettings(),
    isIntegrationPluginEnabled('xero'),
    getRejectedAccountingDocumentUpdateWarnings([{ referenceType: 'SalesOrder', referenceId: id }]),
    getSetting('invoice_trigger'),
    getWmsOrderStatusForSalesOrder(id),
    getWmsOrderPushStateForSalesOrder(id),
    getMergeCandidateForSalesOrder(id),
    getReturnReasons(true),
    getShopRefundDueForSalesOrder(id),
    getMergeHoldForSalesOrder(id),
    getSetting('return_condition_check_enabled'),
    getSetting('refund_returns_in_transit_enabled'),
    getAllocatableWarehouseIds(id),
  ])
  let carriers: string[] = DEFAULT_CARRIERS
  try { if (carriersJson) carriers = JSON.parse(carriersJson) } catch { /* empty */ }

  if (!so) notFound()
  const pegs = await getSalesOrderPegs(id)
  // audit-H2: a fully-paid order whose trigger won't auto-generate an invoice.
  const paidWithoutInvoice = shouldWarnPaidWithoutInvoice({
    becamePaid: Boolean(so.paidAt),
    hasInvoiceNumber: Boolean(so.invoiceNumber),
    invoiceTrigger,
  })
  const stockWarehouseIds = Array.from(new Set([
    ...warehouses.map((warehouse) => warehouse.id),
    so.shipFromWarehouseId,
  ].filter((warehouseId): warehouseId is string => Boolean(warehouseId))))
  // The lines' products and, for a kit line, its components: the page says whether unallocated units have free stock.
  const stockLevels = await getScopedStockLevelMap({
    productIds: Array.from(new Set([
      ...so.lines.map((line) => line.productId),
      ...fulfillmentRequirements.flatMap((row) => row.requirements.map((requirement) => requirement.productId)),
    ].filter((productId): productId is string => Boolean(productId)))),
    warehouseIds: stockWarehouseIds,
  })

  // Supporting documents (a customer purchase order, an email): the routes re-check both permissions.
  const attachments = canViewOrderAttachments(session.user.role, 'sales') ? await listOrderAttachments('sales', so.id) : []
  const canEditAttachments = canEditOrderAttachments(session.user.role, 'sales')

  // The Send quote button exists only while the Settings switch is on (default off).
  const quoteEmailEnabled = so.isQuote ? await isSalesQuoteEmailEnabled() : false
  const customFields = await getCustomFieldCardData('SALES_ORDER', id)
  // The Edit order dialog is the new-order form pre-filled, so it needs the same catalogue; only a page that offers the full edit (a draft, or a confirmed order not yet dispatched) pays for loading it.
  const editForm = resolveSalesOrderEditOffer(so, allocations, shipments, session.user.role).needsForm
    ? await loadEditFormData(session, so, allocatableWarehouseIds)
    : undefined
  // o3d-ngmt.21: the Delete control for a synced invoice — shown only for a user who may process sales, with the switch on, and for a document that reached Xero.
  const invoiceDeleteState = (await documentDeleteUiStates('SALES_INVOICE', [so.id], hasPermission(session.user.role, 'sales.process')))[so.id]

  // The unproven cancelled invoice rows a verification could lift: offered to an Admin or Manager only (the action enforces the same).
  const verifyAbsentCandidates = (VERIFY_ABSENT_ROLES as readonly string[]).includes(session.user.role) ? await getVerifyAbsentCandidates(id) : []

  // EXCHANGES INSIDE A RETURN: the refund dialog's replacement section. Asked only of a person who may refund. The replacement search runs on the server as the person types, so no catalogue is loaded here.
  const exchangeOffer = hasPermission(session.user.role, 'sales.refund') ? await getReturnExchangeOffer(id) : null

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Link href="/sales" aria-label="Back to sales orders" className="text-muted-foreground hover:text-foreground">
          <ChevronLeft aria-hidden="true" className="h-4 w-4" />
        </Link>
        <h1 className="min-w-0 text-2xl font-semibold font-mono [overflow-wrap:anywhere]">{so.displayOrderNumber}</h1>
      </div>
      <SoDetailClient
        order={so}
        warehouses={warehouses}
        currencies={currencies}
        externalOrderLinks={externalOrderLinks}
        wmsOrderStatus={wmsOrderStatus}
        wmsPushState={wmsPushState}
        mergeCandidate={mergeCandidate}
        mergeHold={mergeHold}
        returnReasons={returnReasons}
        returnConditionCheckEnabled={returnConditionCheckSetting === 'true'}
        returnsInTransitEnabled={returnsInTransitSetting === 'true'}
        shopRefundDue={shopRefundDue}
        stockLevels={stockLevels}
        allocatableWarehouseIds={allocatableWarehouseIds}
        initialAllocations={allocations}
        initialShipments={shipments}
        fulfillmentRequirements={fulfillmentRequirements}
        carriers={carriers}
        deliveryTrackingEnabled={deliveryTrackingEnabled === 'true'}
        accountingAvailable={accountingAvailable}
        accountingInvoiceUrlTemplate={invoiceUrlTemplate ?? accountingSettings.invoiceUrlTemplate}
        accountingSyncEnabled={accountingAvailable && accountingSettings.syncEnabled}
        currentUserRole={session.user.role}
        rejectedAccountingSyncs={rejectedAccountingSyncs}
        paidWithoutInvoice={paidWithoutInvoice}
        quoteEmailEnabled={quoteEmailEnabled}
        editForm={editForm}
        exchangeOffer={exchangeOffer}
        invoiceDeleteState={invoiceDeleteState}
        pegs={pegs}
      />
      <ShopRefundsCard orderId={so.id} />
      <ReturnCasesCard orderId={so.id} />
      <VerifyAbsentCard candidates={verifyAbsentCandidates} />
      <CustomFieldsCard
        key={JSON.stringify(customFields.fields.map((f) => [f.id, f.value, f.label, f.options]))}
        data={customFields}
        canEdit={hasPermission(session.user.role, 'sales.create')}
      />
      <OrderAttachmentsCard kind="sales" orderId={so.id} attachments={attachments} canEdit={canEditAttachments} />
    </div>
  )
}

async function loadEditFormData(session: Awaited<ReturnType<typeof requireAuth>>, so: NonNullable<Awaited<ReturnType<typeof getSalesOrder>>>, allocatableWarehouseIds: string[]) {
  // Only the products already on the order are read here (tax category for the lines, stock and cost for the line table). The
  // form's product search runs on the server as the user types, so the catalogue is never loaded into the page.
  const lineProductIds = Array.from(new Set(so.lines.map((line) => line.productId).filter((productId): productId is string => Boolean(productId))))
  const [{ products: lineProducts, stockLevels }, taxRates, customers, avgCogs, users, organisation] = await Promise.all([
    getPickerProductsByIds({ ids: lineProductIds }),
    getTaxRates(),
    getCustomers(),
    getAvgCogsMap(lineProductIds),
    getUsers(),
    getOrganisation(),
  ])
  return {
    allocatableWarehouseIds,
    lineProducts,
    taxRates,
    customers,
    avgCogs,
    users,
    stockLevels,
    currentUserName: session.user.name ?? session.user.email ?? '',
    companyHomeCountry: organisation.country,
  }
}
