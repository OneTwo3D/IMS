import { AccessDenied } from '@/components/auth/access-denied'
import { authorizePage } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import type { Metadata } from 'next'
import { SlidersHorizontal, FolderTree, Undo2 } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { getAdjustmentReasons, getWarehousesForSettings, getAccountCodes } from '@/app/actions/settings'
import { getReturnReasons } from '@/app/actions/return-reasons'
import { getSupplierReturnReasons } from '@/app/actions/supplier-return-reasons'
import { ReturnReasonsTable } from '@/components/settings/return-reasons-table'
import { listCategoryTree } from '@/app/actions/categories'
import { AdjustmentReasonsTable } from '@/components/settings/adjustment-reasons-table'
import { WarehousesTable } from '@/components/settings/warehouses-table'
import { CategoriesTree } from '@/components/settings/categories-tree'
import { getIntegrationPluginState } from '@/lib/integration-plugins'
import { getGoodsInWarehouseStatus } from '@/lib/domain/inventory/goods-in-warehouse'
import { SCANNED_RETURN_REASON_KEY } from '@/lib/domain/inventory/scanned-return-setup'
import { canAddStock, canReduceStock } from '@/lib/domain/inventory/adjustment-reason-direction'
import { getSettingValue } from '@/lib/settings-store'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { PO_SHORT_WRITE_OFF_REASON_KEY } from '@/lib/domain/purchasing/po-short-write-off-setup'
import { GoodsInWarehouseSetting, PoShortWriteOffReasonSetting, ScannedReturnReasonSetting } from '@/components/settings/goods-in-warehouse-setting'

export const metadata: Metadata = { title: 'Inventory Settings' }

export default async function InventorySettingsPage() {
  // o3d-512h: page-level authorization. The (dashboard) layout establishes only
  // AUTHENTICATION, and the sidebar hiding a link is not a boundary — without
  // this, any authenticated role that types the URL renders the page and its
  // reads run. Must stay the FIRST statement so a denial performs no read.
  const gate = await authorizePage('settings.company')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />

  const pluginState = await getIntegrationPluginState()
  const webshopTexts = await isProductEditorEnabled().catch(() => false)
  const [reasons, returnReasons, supplierReturnReasons, warehouses, accountCodes, categories, goodsInWarehouse, scannedReturnReasonId, poShortWriteOffReasonId] = await Promise.all([
    getAdjustmentReasons(),
    getReturnReasons(),
    getSupplierReturnReasons(),
    getWarehousesForSettings(),
    pluginState.xero ? getAccountCodes() : Promise.resolve([]),
    listCategoryTree(),
    getGoodsInWarehouseStatus(),
    getSettingValue(SCANNED_RETURN_REASON_KEY),
    getSettingValue(PO_SHORT_WRITE_OFF_REASON_KEY),
  ])

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-semibold">Inventory Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">Warehouses, stock adjustment reasons, return reasons, and inventory configuration.</p>
      </div>

      <Card className="p-6">
        <WarehousesTable warehouses={warehouses} showStoreSync={pluginState.woocommerce} />
      </Card>

      <Card className="p-6">
        <h2 className="text-base font-semibold mb-1">Goods-in warehouse</h2>
        <p className="text-sm text-muted-foreground mb-4">
          Where received stock waits until it is sorted. The Goods in page under Stock Control lists what is here and moves it to a shelf,
          restock or quarantine warehouse in one step. Leave it unset to keep the page switched off. Choose a warehouse that is not
          available for sale or synced to the store, can receive purchase orders, and is not run by a 3PL.
        </p>
        {goodsInWarehouse.problem ? <p className="mb-4 text-sm text-destructive">{goodsInWarehouse.problem}</p> : null}
        <GoodsInWarehouseSetting
          warehouses={warehouses.filter((w) => w.active).map((w) => ({ id: w.id, code: w.code, name: w.name }))}
          currentId={goodsInWarehouse.configuredId}
        />
        <p className="mt-4 mb-2 text-sm text-muted-foreground">
          Choose a reason here to switch on booking returns. Until then, returns cannot be booked on the scanner or with Book arrival (on the
          order, or under Stock Control → Returns in transit). Returns booked on the scanner go into the goods-in warehouse above. With Book
          arrival they can also go into a returns warehouse. If goods come back without a refund, IMS books their value to the account of this
          reason. The list only shows active reasons that can add stock and have an account.
        </p>
        <ScannedReturnReasonSetting
          reasons={reasons.filter((r) => r.active && canAddStock(r.direction) && r.accountCode).map((r) => ({ id: r.id, name: r.name }))}
          currentId={scannedReturnReasonId}
        />
        <p className="mt-4 mb-2 text-sm text-muted-foreground">
          Sometimes a supplier bills goods that never arrive. Choose a reason here so that these missing units can be written off when you close
          them on the purchase order. IMS then books their value to the account of this reason. The list only shows active reasons that can
          reduce stock and have an account. A reason that uses the Stock in Transit account cannot be saved.
        </p>
        <PoShortWriteOffReasonSetting
          reasons={reasons.filter((r) => r.active && canReduceStock(r.direction) && r.accountCode).map((r) => ({ id: r.id, name: r.name }))}
          currentId={poShortWriteOffReasonId}
        />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <FolderTree className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Product Categories</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Product categories form a tree. Use sub-categories for nested groups
          (e.g. <span className="font-mono text-xs">Apparel &gt; T-Shirts</span>). The same leaf name
          can be reused under different parents. Deleting a category promotes its
          children one level up and reassigns its products to the parent.
        </p>
        <CategoriesTree categories={categories} webshopTexts={webshopTexts} editWebshopTexts={webshopTexts && hasPermission(gate.session.user.role, 'inventory.edit')} />
      </Card>

      <Card className="p-6" id="adjustment-reasons">
        <div className="flex items-center gap-2 mb-4">
          <SlidersHorizontal className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Stock Adjustment Reasons</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Define selectable reasons for stock adjustments.
          {pluginState.xero ? (
            <> Each reason can be linked to an account code from your accounting integration so adjustments can post to a specific account.</>
          ) : null}
        </p>
        <AdjustmentReasonsTable reasons={reasons} accountCodes={accountCodes} showAccountCode={pluginState.xero} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Undo2 className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Return Reasons</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Define the reasons an operator can pick when processing a refund. The returns report counts and values refunds by reason. A
          WooCommerce refund whose reason text matches an active reason name (ignoring case) is mapped to it; any other text is left
          unmapped, and reasons are never created automatically. Set a reason inactive to retire it; one that refunds use cannot be deleted.
        </p>
        <ReturnReasonsTable reasons={returnReasons} />
      </Card>

      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Undo2 className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Supplier Return Reasons</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          The reasons offered on the handheld scanner when goods go back to a supplier. With no active reason the scanner does not offer
          returns to suppliers. Set a reason inactive to retire it; one that returns use cannot be deleted.
        </p>
        <ReturnReasonsTable reasons={supplierReturnReasons} kind="supplier" />
      </Card>
    </div>
  )
}
