import type { Metadata } from 'next'
import { headers } from 'next/headers'
import { requireAdmin } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { getOnboardingState } from '@/app/actions/onboarding'
import { getOrganisation, getBaseCurrencySettings, getEmailSettings } from '@/app/actions/company'
import { getCurrencies } from '@/app/actions/currencies'
import { getTaxRates, getWarehousesForSettings } from '@/app/actions/settings'
import { getShoppingConnectorCredentials } from '@/app/actions/shopping-sync'
import { getAccountingSettingsMasked, getAccountingConnectionStatus } from '@/app/actions/accounting-sync'
import { getWmsOnboardingConnectionData } from '@/app/actions/wms-onboarding'
import { detectPublicAppUrlFromHeaders, getPublicAppUrlInfo } from '@/lib/public-app-url'
import { getSettingValue } from '@/lib/settings-store'
import { OnboardingClient } from './onboarding-client'
import { SetupClosed } from './setup-closed'

export const metadata: Metadata = { title: 'Setup Wizard' }

export default async function OnboardingPage() {
  const session = await requireAdmin()
  const headerList = await headers()
  const suggestedPublicAppUrl = detectPublicAppUrlFromHeaders({
    forwardedHost: headerList.get('x-forwarded-host'),
    forwardedProto: headerList.get('x-forwarded-proto'),
    host: headerList.get('host'),
  })

  // Decided before anything else is read: a closed wizard loads no settings or credentials. Who may open the wizard is
  // unchanged; a closed one now says why instead of redirecting without a word.
  const onboardingState = await getOnboardingState()
  if (onboardingState.complete || !onboardingState.shouldAllowWizard) {
    return <SetupClosed complete={onboardingState.complete} />
  }

  const [
    org,
    baseCurrencySettings,
    currencies,
    taxRates,
    warehouses,
    financialYearStart,
    wcCredentials,
    accountingSettings,
    accountingStatus,
    wmsConnection,
    emailSettings,
    publicAppUrlInfo,
    openingStock,
  ] = await Promise.all([
    getOrganisation(),
    getBaseCurrencySettings(),
    getCurrencies(false),
    getTaxRates(false),
    getWarehousesForSettings(),
    getSettingValue('financial_year_start'),
    getShoppingConnectorCredentials(),
    getAccountingSettingsMasked(),
    getAccountingConnectionStatus(),
    getWmsOnboardingConnectionData(),
    getEmailSettings(),
    getPublicAppUrlInfo(),
    db.stockMovement.findFirst({ where: { type: 'OPENING_STOCK' }, select: { id: true } }),
  ])

  return (
    <OnboardingClient
      initialStepKey={onboardingState.currentStepKey}
      initialSkippedSteps={onboardingState.skippedSteps}
      org={org}
      baseCurrencyLocked={baseCurrencySettings.locked}
      currencies={currencies}
      taxRates={taxRates}
      warehouses={warehouses}
      financialYearStart={financialYearStart ?? '04-06'}
      pluginState={onboardingState.pluginState}
      productCount={onboardingState.productCount}
      openingStockRecorded={!!openingStock}
      companyConfigured={onboardingState.companyConfigured}
      currencyConfigured={onboardingState.currencyConfigured}
      wcCredentials={wcCredentials}
      accountingSettings={accountingSettings}
      accountingStatus={accountingStatus}
      wmsConnection={wmsConnection}
      emailSettings={emailSettings}
      publicAppUrlInfo={publicAppUrlInfo}
      suggestedPublicAppUrl={suggestedPublicAppUrl}
      testEmailDefault={session.user.email}
    />
  )
}
