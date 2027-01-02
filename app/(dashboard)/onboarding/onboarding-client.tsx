'use client'

import { ACCOUNTING_CONNECTORS } from '@/lib/connectors/accounting-registry'
import { useCallback, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  ArrowLeft, ArrowRight, Building2, Check, CheckCircle2, Coins, Download, ExternalLink,
  Loader2, Package, Plug, Receipt, Sparkles, TrendingUp, Warehouse,
} from 'lucide-react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { ToneBadge } from '@/components/ui/status-badge'
import { WizardStepper, type StepDef } from '@/components/onboarding/wizard-stepper'
import { CompanyStep, type CompanyStepHandle } from '@/components/onboarding/company-step'
import { CurrencyStep } from '@/components/onboarding/currency-step'
import { IntegrationsStep } from '@/components/onboarding/integrations-step'
import { ProductsStep } from '@/components/onboarding/products-step'
import { CsvImportFlow } from '@/components/ui/csv-import-flow'
import { TaxRatesTable } from '@/components/settings/tax-rates-table'
import { UnifiedTaxRateMapper } from '@/components/settings/unified-tax-rate-mapper'
import { WarehousesTable } from '@/components/settings/warehouses-table'
import { setOnboardingStep, completeOnboarding } from '@/app/actions/onboarding'
import { importOpeningStockCsv } from '@/app/actions/import'
import type { OrganisationData } from '@/app/actions/company'
import type { CurrencyRow } from '@/app/actions/currencies'
import type { TaxRateRow } from '@/app/actions/settings'
import type { WarehouseRow } from '@/app/actions/settings'
import type { IntegrationPluginState } from '@/lib/integration-plugins'
import { WMS_CONNECTOR_IDS } from '@/lib/connectors/wms/types'
import { isIntegrationsStepReady } from '@/lib/domain/onboarding/integrations-step-readiness'
import {
  initialSkippedSteps,
  ONBOARDING_LATER_LOCATIONS,
  onboardingStepStatus,
  countsAsVisited,
  skippedAfterLeaving,
} from '@/lib/domain/onboarding/step-status'
import type { ShoppingConnectorCredentials } from '@/app/actions/shopping-sync'
import type { AccountingConnectionStatus, AccountingConnectorSettingsMasked } from '@/app/actions/accounting-sync'
import type { WmsOnboardingConnectionData } from '@/app/actions/wms-onboarding'
import type { EmailSettings } from '@/app/actions/company'
import type { PublicAppUrlInfo } from '@/lib/public-app-url'

const STEPS: StepDef[] = [
  { key: 'welcome', label: 'Welcome', icon: Sparkles, skippable: false },
  { key: 'company', label: 'Company Details', icon: Building2, skippable: false },
  { key: 'currency', label: 'Currency & FY', icon: Coins, skippable: false },
  // audit-wrwr: integrations before tax — provider tax rates can only be imported
  // once WooCommerce/Xero are connected.
  { key: 'integrations', label: 'Integrations', icon: Plug, skippable: true },
  { key: 'tax', label: 'Tax Rates', icon: Receipt, skippable: true },
  { key: 'warehouses', label: 'Warehouses', icon: Warehouse, skippable: true },
  { key: 'products', label: 'Import Products', icon: Package, skippable: true },
  { key: 'opening-stock', label: 'Opening Stock', icon: TrendingUp, skippable: true },
  { key: 'done', label: 'All Done', icon: CheckCircle2, skippable: false },
]

type Props = {
  initialStepKey: string
  initialSkippedSteps: string[] | null
  org: OrganisationData
  baseCurrencyLocked: boolean
  companyConfigured: boolean
  currencyConfigured: boolean
  currencies: CurrencyRow[]
  taxRates: TaxRateRow[]
  warehouses: WarehouseRow[]
  financialYearStart: string
  pluginState: IntegrationPluginState
  productCount: number
  openingStockRecorded: boolean
  wcCredentials: ShoppingConnectorCredentials
  accountingSettings: AccountingConnectorSettingsMasked
  accountingStatus: AccountingConnectionStatus
  wmsConnection: WmsOnboardingConnectionData
  emailSettings: EmailSettings
  publicAppUrlInfo: PublicAppUrlInfo
  suggestedPublicAppUrl: string | null
  testEmailDefault: string
}

export function OnboardingClient({
  initialStepKey,
  initialSkippedSteps: storedSkippedSteps,
  org,
  baseCurrencyLocked,
  companyConfigured: initialCompanyConfigured,
  currencyConfigured: initialCurrencyConfigured,
  currencies,
  taxRates,
  warehouses,
  financialYearStart,
  pluginState: initialPluginState,
  productCount,
  openingStockRecorded,
  wcCredentials,
  accountingSettings,
  accountingStatus,
  wmsConnection,
  emailSettings,
  publicAppUrlInfo,
  suggestedPublicAppUrl,
  testEmailDefault,
}: Props) {
  const router = useRouter()
  const companyStepRef = useRef<CompanyStepHandle | null>(null)
  // audit-wrwr: resume by step KEY (reorder-proof); unknown/legacy → start at 0.
  const initialStep = Math.max(0, STEPS.findIndex((s) => s.key === initialStepKey))
  const [step, setStep] = useState(initialStep)
  // Visited is not done: a visited step that was passed without being set up is shown as skipped.
  const [visitedSteps, setVisitedSteps] = useState<Set<string>>(() => new Set(STEPS.slice(0, initialStep).map((s) => s.key)))
  const [skippedSteps, setSkippedSteps] = useState<Set<string>>(() => new Set(initialSkippedSteps(
    storedSkippedSteps,
    STEPS.slice(0, initialStep).map((s) => s.key),
    // Nothing proves the tax step: its rates ship pre-configured.
    (key) => (key === 'warehouses' ? warehouses.length > 1
      : key === 'products' ? productCount > 0
        : key === 'opening-stock' ? openingStockRecorded
          : key === 'integrations' ? isIntegrationsStepReady(initialPluginState, {
            woocommerce: !!wcCredentials.url && !!wcCredentials.key && !!wcCredentials.secretMasked,
            accounting: accountingStatus.connected,
            wms: wmsConnection.configured,
          })
            : false),
  )))
  const [pluginDraft, setPluginDraft] = useState<{ base: IntegrationPluginState; value: IntegrationPluginState } | null>(null)
  const [companyConfiguredOverride, setCompanyConfiguredOverride] = useState<{ base: boolean; value: boolean } | null>(null)
  const [currencyConfiguredOverride, setCurrencyConfiguredOverride] = useState<{ base: boolean; value: boolean } | null>(null)
  const [integrationConnectedOverride, setIntegrationConnectedOverride] = useState<{
    wc: boolean | null
    accounting: boolean | null
    wms: boolean | null
  }>({
    wc: null,
    accounting: null,
    wms: null,
  })
  const [finishing, setFinishing] = useState(false)
  const [finishError, setFinishError] = useState('')
  const [companyStepDirty, setCompanyStepDirty] = useState(false)
  const [taxTouched, setTaxTouched] = useState(false)
  const [warehousesTouched, setWarehousesTouched] = useState(false)
  const [productsImported, setProductsImported] = useState(productCount > 0)
  const [stockImported, setStockImported] = useState(openingStockRecorded)
  const [nextPending, setNextPending] = useState(false)

  const plugins = pluginDraft?.base === initialPluginState ? pluginDraft.value : initialPluginState
  const companyConfigured = companyConfiguredOverride?.base === initialCompanyConfigured
    ? companyConfiguredOverride.value
    : initialCompanyConfigured
  const currencyConfigured = currencyConfiguredOverride?.base === initialCurrencyConfigured
    ? currencyConfiguredOverride.value
    : initialCurrencyConfigured

  const currentStepDef = STEPS[step]
  const isFirst = step === 0
  const isLast = step === STEPS.length - 1

  function markVisited(key: string) {
    setVisitedSteps((prev) => new Set(prev).add(key))
  }

  const wcConnected = integrationConnectedOverride.wc ?? (!!wcCredentials.url && !!wcCredentials.key && !!wcCredentials.secretMasked)
  const accountingConnected = integrationConnectedOverride.accounting ?? accountingStatus.connected
  const wmsEnabled = WMS_CONNECTOR_IDS.some((id) => plugins[id])
  // DERIVED from the registry, like `wmsEnabled`, so the label always names the connector that is
  // actually enabled rather than a hard-coded default.
  const enabledAccountingConnector = ACCOUNTING_CONNECTORS.find((connector) => plugins[connector.id])
  const accountingEnabled = !!enabledAccountingConnector
  const activeAccountingLabel = enabledAccountingConnector?.label ?? 'accounting'
  const wmsConnected = integrationConnectedOverride.wms ?? wmsConnection.configured
  const hasAdditionalWarehouses = warehouses.length > 1

  function isStepReady(index: number) {
    const key = STEPS[index]?.key
    if (key === 'company') return companyConfigured || companyStepDirty
    if (key === 'currency') return currencyConfigured
    // Tax rates ship pre-configured, so their presence proves nothing. A change made here does, and a step once done stays done.
    if (key === 'tax') return taxTouched || (visitedSteps.has('tax') && !skippedSteps.has('tax'))
    if (key === 'integrations') {
      // THE ONE RULE (lib/domain/onboarding/integrations-step-readiness.ts), fed from props and the connection overrides the step reports
      // up: no second copy of it here, and no child-reported override that is still null on the first render and on SSR.
      return isIntegrationsStepReady(plugins, { woocommerce: wcConnected, accounting: accountingConnected, wms: wmsConnected })
    }
    if (key === 'warehouses') return hasAdditionalWarehouses || warehousesTouched
    if (key === 'products') return productsImported
    if (key === 'opening-stock') return stockImported
    return true
  }

  function statusOf(key: string) {
    return onboardingStepStatus({ visited: visitedSteps.has(key), skipped: skippedSteps.has(key), setUp: isStepReady(STEPS.findIndex((s) => s.key === key)) })
  }

  // An optional step never blocks: the button says "Skip for now" until there is something on it.
  function canAdvanceFromCurrentStep() {
    return STEPS[step].skippable || isStepReady(step)
  }

  function canAccessStep(index: number) {
    if (index === step) return true
    if (index < step) return true
    if (index === step + 1) return canAdvanceFromCurrentStep()
    return STEPS.slice(0, index).every((_, priorIndex) => visitedSteps.has(STEPS[priorIndex].key))
  }

  async function persistCurrentStepBeforeAdvance(targetIndex: number) {
    if (targetIndex <= step) return true
    if (STEPS[step].key !== 'company' || (companyConfigured && !companyStepDirty)) return true

    const saved = await companyStepRef.current?.save()
    return Boolean(saved)
  }

  async function goTo(index: number) {
    if (!canAccessStep(index)) return
    const canLeaveCurrentStep = await persistCurrentStepBeforeAdvance(index)
    if (!canLeaveCurrentStep) return

    const leaving = STEPS[step].key
    const leave = { key: leaving, ready: isStepReady(step), forward: index > step }
    const nextSkipped = skippedAfterLeaving(skippedSteps, leave)
    if (countsAsVisited(leave)) markVisited(leaving)
    setSkippedSteps(nextSkipped)
    setStep(index)
    await setOnboardingStep(STEPS[index].key, [...nextSkipped])
  }

  async function handleNext() {
    setNextPending(true)
    try {
      const nextStep = Math.min(step + 1, STEPS.length - 1)
      await goTo(nextStep)
    } finally {
      setNextPending(false)
    }
  }

  async function handleBack() {
    await goTo(Math.max(step - 1, 0))
  }

  const handleCompanyDirtyChange = useCallback((dirty: boolean) => {
    setCompanyStepDirty(dirty)
  }, [])

  const handlePluginStateChange = useCallback((nextPlugins: IntegrationPluginState) => {
    setPluginDraft({ base: initialPluginState, value: nextPlugins })
  }, [initialPluginState])

  const handleIntegrationConnectionStateChange = useCallback((updates: {
    wc?: boolean
    accounting?: boolean
    wms?: boolean
  }) => {
    setIntegrationConnectedOverride((prev) => ({
      wc: updates.wc ?? prev.wc,
      accounting: updates.accounting ?? prev.accounting,
      wms: updates.wms ?? prev.wms,
    }))
  }, [])

  function downloadOpeningStockTemplate() {
    // Columns accepted by importOpeningStockCsv (app/actions/import.ts) + one
    // illustrative row the user replaces with their data.
    const header = 'sku,warehouseCode,qty,unitCostBase,note'
    const example = 'SKU-001,MAIN,100,12.50,Opening balance'
    const blob = new Blob([`${header}\n${example}\n`], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'opening-stock-template.csv'
    a.click()
    URL.revokeObjectURL(url)
  }

  async function handleFinish() {
    setFinishing(true)
    setFinishError('')
    const result = await completeOnboarding()
    if (!result.success) {
      setFinishError(result.error ?? 'Failed to complete onboarding.')
      setFinishing(false)
      return
    }
    markVisited('done')
    router.push('/dashboard')
  }

  const shoppingEnabled = plugins.woocommerce
  const currentStepReady = isStepReady(step)
  const skippedKeys = STEPS.filter((s) => statusOf(s.key) === 'skipped').map((s) => s.key)
  const taxProviders = [
    shoppingEnabled && wcConnected ? 'WooCommerce' : null,
    accountingEnabled && accountingConnected ? activeAccountingLabel : null,
  ].filter(Boolean).join(' and ')

  return (
    <div className="max-w-5xl mx-auto">
      <div className="flex flex-col lg:flex-row gap-6">
        {/* Left rail — stepper */}
        <aside className="lg:w-56 shrink-0">
          <div className="lg:sticky lg:top-6">
            <WizardStepper
              steps={STEPS}
              currentStep={step}
              completedSteps={new Set(STEPS.filter((s) => statusOf(s.key) === 'done').map((s) => s.key))}
              skippedSteps={new Set(skippedKeys)}
              isStepAccessible={canAccessStep}
              onStepClick={goTo}
            />
          </div>
        </aside>

        {/* Main content */}
        <div className="flex-1 min-w-0">
          <Card className="p-6">
            {/* Step 0: Welcome */}
            {currentStepDef.key === 'welcome' && (
              <div className="space-y-4">
                <div className="flex items-center gap-3">
                  <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center">
                    <Sparkles className="h-5 w-5 text-primary" />
                  </div>
                  <h2 className="text-xl font-semibold">Welcome to One Two Inventory</h2>
                </div>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  This setup wizard will guide you through the initial configuration of your inventory
                  management system. You&apos;ll set up your company details, currency, tax rates,
                  integrations, warehouses, and optionally import your product catalog.
                </p>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  Each step saves independently — you can leave and return at any time. Optional
                  steps can be skipped and configured later from Settings.
                </p>
                <Button onClick={handleNext} className="mt-2">
                  Get Started <ArrowRight className="h-4 w-4 ml-2" />
                </Button>
              </div>
            )}

            {/* Step 1: Company Details */}
            {currentStepDef.key === 'company' && (
              <CompanyStep
                ref={companyStepRef}
                org={org}
                emailSettings={emailSettings}
                publicAppUrlInfo={publicAppUrlInfo}
                suggestedPublicAppUrl={suggestedPublicAppUrl}
                testEmailDefault={testEmailDefault}
                onDirtyChange={handleCompanyDirtyChange}
                onSaved={() => {
                  setCompanyConfiguredOverride({ base: initialCompanyConfigured, value: true })
                  setCompanyStepDirty(false)
                  markVisited('company')
                }}
              />
            )}

            {/* Step 2: Currency & Financial Year */}
            {currentStepDef.key === 'currency' && (
              <CurrencyStep
                baseCurrency={org.baseCurrency}
                baseCurrencyLocked={baseCurrencyLocked}
                currencies={currencies}
                financialYearStart={financialYearStart}
                onSaved={() => {
                  setCurrencyConfiguredOverride({ base: initialCurrencyConfigured, value: true })
                  markVisited('currency')
                }}
              />
            )}

            {/* Step 3: Tax Rates */}
            {currentStepDef.key === 'tax' && (
              <div className="space-y-4">
                <div>
                  <h2 className="text-lg font-semibold">Tax Rates</h2>
                  <p className="text-sm text-muted-foreground mt-1">
                    Review the pre-configured tax rates below. Add, edit, or remove rates as needed
                    {taxProviders ? `, then map them to your ${taxProviders} tax rates.` : '.'}
                  </p>
                </div>
                <TaxRatesTable taxRates={taxRates} onChanged={() => setTaxTouched(true)} />
                <UnifiedTaxRateMapper
                  context="onboarding"
                  wcConnected={plugins.woocommerce && wcConnected}
                  accountingConnected={accountingEnabled && accountingConnected}
                  onChanged={() => setTaxTouched(true)}
                />
              </div>
            )}

            {/* Step 4: Integrations */}
            {currentStepDef.key === 'integrations' && (
              <IntegrationsStep
                pluginState={plugins}
                wcCredentials={wcCredentials}
                accountingSettings={accountingSettings}
                accountingStatus={accountingStatus}
                wmsConnection={wmsConnection}
                publicAppUrlInfo={publicAppUrlInfo}
                onPluginStateChange={handlePluginStateChange}
                onConnectionStateChange={handleIntegrationConnectionStateChange}
              />
            )}

            {/* Step 5: Warehouses */}
            {currentStepDef.key === 'warehouses' && (
              <div className="space-y-4">
                <div>
                  <h2 className="text-lg font-semibold">Warehouses</h2>
                  <p className="text-sm text-muted-foreground mt-1">
                    Review your default warehouse and add additional locations if you store
                    inventory in multiple places.
                  </p>
                </div>
                <WarehousesTable warehouses={warehouses} showStoreSync={false} onChanged={() => setWarehousesTouched(true)} />
              </div>
            )}

            {/* Step 6: Import Products */}
            {currentStepDef.key === 'products' && (
              <ProductsStep
                shoppingConnectorEnabled={shoppingEnabled}
                wcEnabled={plugins.woocommerce}
                wcConnected={wcConnected}
                productCount={productCount}
                onImported={() => setProductsImported(true)}
              />
            )}

            {/* Step 7: Opening Stock */}
            {currentStepDef.key === 'opening-stock' && (
              <div className="space-y-6">
                <div>
                  <h2 className="text-lg font-semibold">Opening Stock</h2>
                  <p className="text-sm text-muted-foreground mt-1">
                    Import your current stock levels and unit costs. This sets up FIFO cost layers
                    so cost-of-goods calculations are accurate from day one.
                  </p>
                </div>

                {stockImported && (
                  <div className="flex items-center gap-2 rounded-lg bg-success-soft p-3 text-sm text-success-ink">
                    <Check className="h-4 w-4 shrink-0" />
                    <p>Opening stock imported successfully.</p>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3">
                  <Button variant="ghost" onClick={downloadOpeningStockTemplate}>
                    <Download className="h-4 w-4 mr-2" />
                    Download template
                  </Button>
                  <CsvImportFlow action={importOpeningStockCsv} onDone={() => setStockImported(true)}>
                    {({ busy, openFilePicker }) => (
                      <Button variant="outline" onClick={openFilePicker} disabled={busy}>
                        <TrendingUp className="h-4 w-4 mr-2" />
                        {busy ? 'Importing...' : 'Import Opening Stock CSV'}
                      </Button>
                    )}
                  </CsvImportFlow>
                </div>

                <p className="text-xs text-muted-foreground">
                  Download the template, fill in one row per SKU/warehouse — columns:
                  <code className="mx-1">sku</code>, <code className="mx-1">warehouseCode</code>,
                  <code className="mx-1">qty</code>, <code className="mx-1">unitCostBase</code> (cost per unit in your
                  base currency), and an optional <code className="mx-1">note</code> — then import it. Products and
                  warehouses must exist first; replace the example row.
                </p>
              </div>
            )}

            {/* Step 8: Done */}
            {currentStepDef.key === 'done' && (
              <div className="space-y-6">
                <div className="flex items-center gap-3">
                  <div className="h-10 w-10 rounded-full bg-green-100 flex items-center justify-center">
                    <CheckCircle2 className="h-5 w-5 text-green-600" />
                  </div>
                  <h2 className="text-xl font-semibold">Setup Complete</h2>
                </div>

                <p className="text-sm text-muted-foreground leading-relaxed">
                  Your system is ready to use. Anything marked Skipped below has not been set up yet;
                  you can do it at any time from the pages shown.
                </p>

                {/* Summary: a skipped step says so, in words, with where to set it up. */}
                <ul className="grid grid-cols-1 sm:grid-cols-2 gap-3" aria-label="Setup steps">
                  {STEPS.slice(1, -1).map((s) => {
                    const status = statusOf(s.key)
                    const later = ONBOARDING_LATER_LOCATIONS[s.key]
                    return (
                      <li key={s.key} className="flex items-start gap-2 text-sm">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span>{s.label}</span>
                            <ToneBadge tone={status === 'done' ? 'success' : 'neutral'} size="sm">
                              {status === 'done' ? 'Done' : status === 'skipped' ? 'Skipped' : 'Not visited'}
                            </ToneBadge>
                          </div>
                          {status === 'skipped' && later && (
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Set up later in{' '}
                              <Link href={later.href} className="inline-block py-0.5 underline">{later.label}</Link>
                            </p>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>

                {/* Integration follow-up reminders */}
                {(shoppingEnabled || accountingEnabled || wmsEnabled) && (
                  <div className="rounded-lg border border-info-solid/30 bg-info-soft p-4 space-y-2">
                    <h3 className="text-sm font-medium text-info-ink">Next Steps for Integrations</h3>
                    <ul className="text-sm text-info-ink space-y-1.5">
                      {shoppingEnabled && (
                        <li className="flex items-start gap-2">
                          <ArrowRight className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                          <span>
                            Configure tax rate mapping and order status mapping in{' '}
                            <Link href="/sync" className="font-medium hover:underline inline-flex items-center gap-0.5">
                              Integrations <ExternalLink className="h-3 w-3" />
                            </Link>
                          </span>
                        </li>
                      )}
                      {accountingEnabled && !accountingStatus.connected && (
                        <li className="flex items-start gap-2">
                          <ArrowRight className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                          <span>
                            Complete the {activeAccountingLabel} OAuth connection in{' '}
                            <Link href="/sync" className="font-medium hover:underline inline-flex items-center gap-0.5">
                              Integrations <ExternalLink className="h-3 w-3" />
                            </Link>
                          </span>
                        </li>
                      )}
                      {accountingEnabled && accountingStatus.connected && (
                        <li className="flex items-start gap-2">
                          <ArrowRight className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                          <span>
                            Sync chart of accounts and complete account mapping in{' '}
                            <Link href="/sync" className="font-medium hover:underline inline-flex items-center gap-0.5">
                              Integrations <ExternalLink className="h-3 w-3" />
                            </Link>
                          </span>
                        </li>
                      )}
                      {wmsEnabled && (
                        <li className="flex items-start gap-2">
                          <ArrowRight className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                          <span>
                            Bind a warehouse to your WMS and set the courier mapping / dispatch options in{' '}
                            <Link href="/sync" className="font-medium hover:underline inline-flex items-center gap-0.5">
                              Integrations <ExternalLink className="h-3 w-3" />
                            </Link>
                          </span>
                        </li>
                      )}
                      {wmsEnabled && (
                        <li className="flex items-start gap-2">
                          <ArrowRight className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                          <span>
                            Enable <span className="font-medium">WMS Order Dispatch Push</span> (off by default) in{' '}
                            <Link href="/settings/system?tab=scheduler" className="font-medium hover:underline inline-flex items-center gap-0.5">
                              System Settings → Scheduler <ExternalLink className="h-3 w-3" />
                            </Link>{' '}
                            so paid, ready-to-fulfil orders push to the WMS automatically.
                          </span>
                        </li>
                      )}
                    </ul>
                  </div>
                )}

                {finishError && <p className="text-sm text-destructive">{finishError}</p>}

                <Button onClick={handleFinish} disabled={finishing} size="lg">
                  {finishing ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                  Go to Dashboard
                </Button>
              </div>
            )}
          </Card>

          {/* Navigation buttons */}
          {!isFirst && !isLast && currentStepDef.skippable && !currentStepReady && (
            <p className="mt-4 text-sm text-muted-foreground" id="onboarding-optional-hint">
              {currentStepDef.key === 'warehouses'
                ? 'This step is optional: one warehouse is enough to start.'
                : currentStepDef.key === 'integrations' && (shoppingEnabled || accountingEnabled || wmsEnabled)
                  ? 'Not every integration you switched on is connected yet. You can still carry on.'
                  : 'This step is optional.'}
              {' '}You can set it up later in {ONBOARDING_LATER_LOCATIONS[currentStepDef.key]?.label ?? 'Settings'}.
            </p>
          )}

          {!isFirst && !isLast && (
            <div className="flex items-center justify-between mt-4">
              <Button variant="ghost" onClick={handleBack} disabled={isFirst}>
                <ArrowLeft className="h-4 w-4 mr-2" />
                Back
              </Button>

              <Button
                onClick={handleNext}
                disabled={nextPending || !canAdvanceFromCurrentStep()}
                aria-describedby={currentStepDef.skippable && !currentStepReady ? 'onboarding-optional-hint' : undefined}
              >
                {nextPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                {currentStepDef.skippable && !currentStepReady ? 'Skip for now' : 'Next'}
                <ArrowRight className="h-4 w-4 ml-2" />
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
