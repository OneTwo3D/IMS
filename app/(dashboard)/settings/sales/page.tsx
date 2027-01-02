import { AccessDenied } from '@/components/auth/access-denied'
import { HelpLink } from '@/components/help/help-link'
import { HELP_TOPICS } from '@/lib/help/help-topics'
import { authorizePage } from '@/lib/auth/server'
import type { Metadata } from 'next'
import Link from 'next/link'
import { db } from '@/lib/db'
import { loadRecordLinks, recordKey } from '@/lib/domain/sync/record-links'
import { AlertTriangle, FileText, Mail, PackageX, Repeat2, ShieldAlert, Truck } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { getReturnConditionCheckStatus, getSetting } from '@/app/actions/settings'
import { getRecentInvoicePdfTokenSecurityEvents, getRecentTaxRateFallbackEvents } from '@/app/actions/activity-log'
import { InvoiceTriggerSetting } from '@/components/settings/invoice-trigger'
import { DispatchEmailSetting } from '@/components/settings/dispatch-email'
import { CustomerLanguageSetting } from '@/components/settings/customer-language'
import { CrmTimelineEmailsSetting } from '@/components/settings/crm-timeline-emails'
import { ReturnExchangeSetting } from '@/components/settings/return-exchange'
import { ReturnConditionCheckStatus } from '@/components/settings/return-condition-check'
import { DeliveryTrackingSettings } from '@/components/settings/delivery-tracking'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { formatDateTime } from '@/lib/format-datetime'
import { getDisplayTimeZone } from '@/lib/display-timezone'

export const metadata: Metadata = { title: 'Sales Settings' }

export default async function SalesSettingsPage() {
  // o3d-512h: page-level authorization. The (dashboard) layout establishes only
  // AUTHENTICATION, and the sidebar hiding a link is not a boundary — without
  // this, any authenticated role that types the URL renders the page and its
  // reads run. Must stay the FIRST statement so a denial performs no read.
  const gate = await authorizePage('settings.company')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />

  const [
    invoiceTrigger,
    dispatchEmailEnabled,
    storefrontCustomerEmailEnabled,
    customerLanguageEnabled,
    returnExchangeEnabled,
    returnConditionCheck,
    crmTimelineEmailsEnabled,
    trackingEnabled,
    trackingSource,
    trackshipKey,
    carriersJson,
    woocommerceEnabled,
    recentTaxFallbackEvents,
    recentInvoicePdfTokenSecurityEvents,
  ] = await Promise.all([
    getSetting('invoice_trigger'),
    getSetting('dispatch_email_enabled'),
    getSetting('storefront_customer_email_enabled'),
    getSetting('customer_language_enabled'),
    getSetting('return_exchange_enabled'),
    getReturnConditionCheckStatus(),
    getSetting('crm_timeline_emails_enabled'),
    getSetting('delivery_tracking_enabled'),
    getSetting('delivery_tracking_source'),
    getSetting('trackship_api_key'),
    getSetting('shipping_carriers'),
    isIntegrationPluginEnabled('woocommerce'),
    getRecentTaxRateFallbackEvents(5),
    getRecentInvoicePdfTokenSecurityEvents(5),
  ])
  const tz = await getDisplayTimeZone()
  // The events name their order by its stored id; show the order number.
  const securityOrderNames = await loadRecordLinks(db, recentInvoicePdfTokenSecurityEvents.map((event) => ({ type: 'SalesOrder', id: event.orderId })))

  let carriers: string[] = []
  try { carriers = carriersJson ? JSON.parse(carriersJson) : [] } catch { /* empty */ }

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <HelpLink target={HELP_TOPICS.salesSettings} className="float-right ml-2" />
        <h1 className="text-2xl font-semibold">Sales Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">Invoice generation, shipping carriers and delivery tracking.</p>
      </div>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <FileText className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Invoice Generation</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Configure when sales order invoices are automatically generated.
        </p>
        <InvoiceTriggerSetting currentValue={invoiceTrigger ?? 'manual'} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Mail className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Dispatch Email</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Send direct (non-storefront) customers a dispatch notification with tracking when their order ships.
        </p>
        <DispatchEmailSetting currentValue={dispatchEmailEnabled ?? 'false'} storefrontValue={storefrontCustomerEmailEnabled ?? 'false'} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Mail className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Customer e-mail language</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Write order e-mails to customers in the language of the order.
        </p>
        <CustomerLanguageSetting currentValue={customerLanguageEnabled ?? 'false'} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Repeat2 className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Exchanges inside a return</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Let the refund dialog record replacement items together with the return. They become new lines on the same order, linked to the refund.
        </p>
        <ReturnExchangeSetting currentValue={returnExchangeEnabled ?? 'false'} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <PackageX className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Condition check on returns</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Ask for the condition of returned items when they are restocked, and keep unsellable items in a quarantine warehouse (a warehouse of type Quarantine) until they are written off or moved back to stock. An administrator switch, set from the command line.
        </p>
        <ReturnConditionCheckStatus enabled={returnConditionCheck.enabled} issues={returnConditionCheck.issues} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Mail className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Emails on the customer timeline</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Show the emails IMS sent for a customer&apos;s orders on the customer page timeline.
        </p>
        <CrmTimelineEmailsSetting currentValue={crmTimelineEmailsEnabled ?? 'false'} />
      </Card>

      {woocommerceEnabled && (
        <Card className="p-6">
          <div className="flex items-center gap-2 mb-4">
            <Truck className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-base font-semibold">Shipping & Delivery Tracking</h2>
          </div>
          <p className="text-sm text-muted-foreground mb-4">
            Configure shipping carriers and delivery tracking for the active shopping connector.
          </p>
          <DeliveryTrackingSettings
            enabled={trackingEnabled === 'true'}
            source={trackingSource ?? 'shopping_connector'}
            apiKey={trackshipKey ?? ''}
            carriers={carriers}
            allowShoppingConnectorSource
          />
        </Card>
      )}

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <AlertTriangle className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Recent Tax Rate Fallbacks</h2>
        </div>
        {recentTaxFallbackEvents.length === 0 ? (
          <p className="text-sm text-muted-foreground">No recent tax-rate fallback events.</p>
        ) : (
          <div className="space-y-3">
            {recentTaxFallbackEvents.map((event) => (
              <div key={event.id} className="rounded-md border p-3">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-medium">{event.description}</p>
                  <span className={event.level === 'ERROR' ? 'text-xs font-medium text-destructive' : 'text-xs text-muted-foreground'}>
                    {event.level}
                  </span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {formatDateTime(event.createdAt, undefined, tz)} · {event.action}
                </p>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <ShieldAlert className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Recent Invoice PDF Token Security Signals</h2>
        </div>
        {recentInvoicePdfTokenSecurityEvents.length === 0 ? (
          <p className="text-sm text-muted-foreground">No recent copied-session or changed-IP invoice PDF token events.</p>
        ) : (
          <div className="space-y-3">
            {recentInvoicePdfTokenSecurityEvents.map((event) => (
              <div key={event.orderId} className="rounded-md border p-3">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-medium">
                    <Link className="underline underline-offset-2" href={`/sales/${event.orderId}`}>
                      {securityOrderNames[recordKey('SalesOrder', event.orderId)]?.label ?? `Sales order ${event.orderId}`}
                    </Link>
                  </p>
                  <span className="text-xs font-medium text-destructive">{event.eventCount} warning{event.eventCount === 1 ? '' : 's'}</span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {event.wrongSessionCount} session mismatch - {event.wrongIpCount} IP mismatch - latest {formatDateTime(event.latestAt, undefined, tz)}
                </p>
                <p className="mt-2 text-xs text-muted-foreground">{event.latestDescription}</p>
                {event.userAgents.length > 0 && (
                  <p className="mt-2 truncate text-xs text-muted-foreground">
                    User agents: {event.userAgents.slice(0, 3).join(' - ')}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}
