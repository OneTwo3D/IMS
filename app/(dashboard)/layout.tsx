export const dynamic = 'force-dynamic'

import { ACCOUNTING_CONNECTORS } from '@/lib/connectors/accounting-registry'
import { redirect } from 'next/navigation'
import { db } from '@/lib/db'
import { requireAuth } from '@/lib/auth/server'
import { DashboardShell } from '@/components/layout/dashboard-shell'
import { getIntegrationPluginStateWith, isIntegrationModuleVisible } from '@/lib/integration-plugins'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'
import { BaseCurrencyProvider } from '@/components/providers/base-currency-provider'
import { TimeZoneProvider } from '@/components/providers/timezone-provider'
import { PersonalDataExportProvider } from '@/components/export/personal-data-export-context'
import { DEFAULT_TIMEZONE } from '@/lib/format-datetime'
import { getNeedsAttentionView } from '@/app/actions/needs-attention'
import { getShellStatusSummary } from '@/lib/shell/status-summary'
import { CART_ENGINE_SWITCH_KEY } from '@/lib/domain/cart/settings'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await requireAuth()

  if (session.user.totpEnabled && !session.user.totpVerified) redirect('/2fa')

  const [org, { pluginState, values: settings }, baseCurrency, statusSummary, returnCasesEnabled] = await Promise.all([
    db.organisation.findFirst({ select: { name: true, logoUrl: true, timezone: true } }),
    getIntegrationPluginStateWith([CART_ENGINE_SWITCH_KEY]),
    getBaseCurrencyDisplay(),
    getShellStatusSummary(session.user.role, () => getNeedsAttentionView()).catch(() => ({ needsAction: null, warnings: null, inProgress: null })),
    readReturnCasesEnabled(db).catch(() => false),
  ])
  const cartEngineEnabled = settings.get(CART_ENGINE_SWITCH_KEY) === 'true'

  return (
    <BaseCurrencyProvider value={baseCurrency}>
      <TimeZoneProvider value={org?.timezone ?? DEFAULT_TIMEZONE}>
      <DashboardShell
        companyName={org?.name}
        logoUrl={org?.logoUrl}
        userRole={session.user.role}
        userName={session.user.name ?? ''}
        userEmail={session.user.email ?? ''}
        userPictureUrl={session.user.pictureUrl}
        shoppingIntegrationEnabled={pluginState.woocommerce}
        accountingIntegrationEnabled={ACCOUNTING_CONNECTORS.some((connector) => pluginState[connector.id])}
        wmsIntegrationEnabled={isIntegrationModuleVisible('wms', pluginState)}
        cartEngineEnabled={cartEngineEnabled}
        returnCasesEnabled={returnCasesEnabled}
        statusSummary={statusSummary}
      >
        <PersonalDataExportProvider role={session.user.role}>
          {children}
        </PersonalDataExportProvider>
      </DashboardShell>
      </TimeZoneProvider>
    </BaseCurrencyProvider>
  )
}
