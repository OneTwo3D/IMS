import { AccessDenied } from '@/components/auth/access-denied'
import { HelpLink } from '@/components/help/help-link'
import { HELP_TOPICS } from '@/lib/help/help-topics'
import { authorizePage } from '@/lib/auth/server'
import type { Metadata } from 'next'
import { PackageOpen, Percent, Ship } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { getSetting, getPurchaseUnits } from '@/app/actions/settings'
import { PurchaseUnitsTable } from '@/components/settings/purchase-units-table'
import { LandedCostMethodSetting } from '@/components/settings/landed-cost-method'
import { PoMarginThresholdSetting } from '@/components/settings/po-margin-threshold'
import { getPoMarginThresholdSettings, listCategoriesForMarginOverride } from '@/app/actions/po-margin-threshold'

export const metadata: Metadata = { title: 'Purchasing Settings' }

export default async function PurchasingSettingsPage() {
  // o3d-512h: page-level authorization. The (dashboard) layout establishes only
  // AUTHENTICATION, and the sidebar hiding a link is not a boundary — without
  // this, any authenticated role that types the URL renders the page and its
  // reads run. Must stay the FIRST statement so a denial performs no read.
  const gate = await authorizePage('settings.company')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />

  const [purchaseUnits, landedCostMethod, marginThreshold, marginCategories] = await Promise.all([
    getPurchaseUnits(false),
    getSetting('default_landed_cost_method'),
    getPoMarginThresholdSettings(),
    listCategoriesForMarginOverride(),
  ])

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <HelpLink target={HELP_TOPICS.purchasingSettings} className="float-right ml-2" />
        <h1 className="text-2xl font-semibold">Purchasing Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">Purchase units and landed cost configuration.</p>
      </div>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <PackageOpen className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Purchase Units</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Define purchase packaging units and their conversion to stock units. For example,
          if you buy wire in 1 km rolls but stock it in metres, create a unit with conversion
          factor 1000.
        </p>
        <PurchaseUnitsTable units={purchaseUnits} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Ship className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Landed Cost Distribution</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Default method for distributing additional costs (shipping, customs, fees) across
          purchase order line items. This can be overridden per PO.
        </p>
        <LandedCostMethodSetting currentMethod={landedCostMethod ?? 'BY_VALUE'} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Percent className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Minimum Margin</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Set the lowest gross margin a purchase order line may have, against the product&apos;s list price ex-VAT.
          Lines below it are flagged on the order form, and in block mode the order cannot be saved or sent without an
          override note. Internal only: margins are never shown to suppliers.
        </p>
        <PoMarginThresholdSetting initial={marginThreshold} categories={marginCategories} />
      </Card>
    </div>
  )
}
