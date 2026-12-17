import 'dotenv/config'
import { db } from '../lib/db/index.ts'
import { lockStorefrontMappingWrites } from '../lib/tax/storefront-mapping-write.ts'
import { lockIntegrationPluginSelection } from '../lib/integration-plugin-selection-lock.ts'
import { importWcOrder } from '../lib/connectors/woocommerce/sync/order-import.ts'
import type { WcFullOrder, WcRefund } from '../lib/connectors/woocommerce/sync/types.ts'
import { addMoney, multiplyMoney, roundQuantity, toDecimal } from '../lib/domain/math/decimal.ts'

function uniqueSuffix() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

async function upsertSetting(key: string, value: string) {
  await db.setting.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  })
}

/**
 * The plugin flags, under the connector-selection lock (o3d-osl8 round 6, finding 2).
 *
 * These decide which accounting connector is ACTIVE, and cancelOrphanedAccountingSyncRows discards
 * a non-active connector's queue from that answer. A fixture that flipped them with a bare upsert
 * was a writer that took no lock — one of the several concrete bypasses (this, the sibling
 * landed-cost fixture, the full-chain quiesce harness, the e2e mintsoft route and the full database
 * reset) that made the sweep's generation check the only thing standing between a concurrent cancel
 * and the live queue, and a check that verifies then commits is not a fence. Fixtures
 * run against a disposable database, but the point of routing them through the same helper is that
 * "this writer is special" is exactly how the bypass got there in the first place.
 */
async function seedPluginFlags(flags: Record<string, boolean>) {
  await db.$transaction(async (tx) => {
    await lockIntegrationPluginSelection(tx)
    for (const [key, value] of Object.entries(flags)) {
      await tx.setting.upsert({ where: { key }, update: { value: String(value) }, create: { key, value: String(value) } })
    }
  })
}

async function seedAccountingSettings() {
  await seedPluginFlags({ plugin_xero_enabled: true, plugin_woocommerce_enabled: true })
  await Promise.all([
    upsertSetting('xero_sync_enabled', 'true'),
    upsertSetting('xero_daily_batch_enabled', 'true'),
    upsertSetting('xero_sales_account', '200'),
    upsertSetting('xero_shipping_account', '210'),
    upsertSetting('xero_discount_account', '220'),
    upsertSetting('xero_cogs_account', '500'),
    upsertSetting('xero_inventory_account', '630'),
    upsertSetting('xero_allocated_inventory_account', '631'),
    upsertSetting('xero_unearned_revenue_account', '820'),
    upsertSetting('xero_transit_account', '640'),
  ])
}

async function seedManualFxOrderUiScenario() {
  await seedAccountingSettings()

  await db.currency.upsert({
    where: { code: 'JPY' },
    update: {
      name: 'Japanese Yen',
      symbol: 'JPY',
      symbolPosition: 'PREFIX',
      active: true,
    },
    create: {
      code: 'JPY',
      name: 'Japanese Yen',
      symbol: 'JPY',
      symbolPosition: 'PREFIX',
      active: true,
    },
  })
  await db.fxRate.create({
    data: {
      fromCurrency: 'GBP',
      toCurrency: 'JPY',
      rate: 173.456789,
    },
  })

  console.log(JSON.stringify({
    currency: 'JPY',
    expectedLineUnitAmount: 1234.56,
    expectedLineDiscountAmount: 15,
    expectedShippingAmount: 50,
    expectedOrderDiscountAmount: 25,
  }))
}

async function ensureDefaultWarehouse() {
  // At most one warehouse may carry the default-return flag (partial unique index): clear any other holder before DEFAULT takes it.
  await db.warehouse.updateMany({ where: { defaultReturnWarehouse: true, code: { not: 'DEFAULT' } }, data: { defaultReturnWarehouse: false } })
  return db.warehouse.upsert({
    where: { code: 'DEFAULT' },
    update: {
      name: 'Default',
      type: 'STANDARD',
      availableForSale: true,
      syncToStore: false,
      isDefault: true,
      defaultReturnWarehouse: true,
      active: true,
    },
    create: {
      code: 'DEFAULT',
      name: 'Default',
      type: 'STANDARD',
      availableForSale: true,
      syncToStore: false,
      isDefault: true,
      defaultReturnWarehouse: true,
      active: true,
    },
  })
}

async function seedFxRefundScenario() {
  const suffix = uniqueSuffix()
  await seedAccountingSettings()
  const warehouse = await ensureDefaultWarehouse()
  const customer = await db.customer.create({
    data: {
      firstName: 'FX',
      lastName: `Refund ${suffix}`,
      email: `fx-refund-${suffix}@example.com`,
      active: true,
    },
  })
  const product = await db.product.create({
    data: {
      sku: `E2E-FX-REFUND-${suffix}`,
      name: `FX Refund ${suffix}`,
      type: 'SIMPLE',
      lifecycleStatus: 'ACTIVE',
      salesPriceBase: 10,
      salesPriceTaxInclusive: false,
      taxCategory: 'STANDARD',
      stockUnit: 'pcs',
      oversellAllowed: false,
      active: true,
    },
  })

  const fxRate = 173.456789
  const unitPriceForeign = 1234.5678
  const unitPriceBase = Math.round((unitPriceForeign / fxRate) * 1_000_000) / 1_000_000
  const totalBase = Math.round((unitPriceForeign / fxRate) * 10_000) / 10_000

  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SO-FX-${suffix}`,
      externalOrderNumber: `FX-${suffix}`,
      status: 'SHIPPED',
      currency: 'JPY',
      fxRateToBase: fxRate,
      customerId: customer.id,
      customerName: `${customer.firstName} ${customer.lastName}`,
      customerEmail: customer.email,
      billingAddress: { country: 'JP' } as never,
      shippingAddress: { country: 'JP' } as never,
      subtotalForeign: unitPriceForeign,
      shippingForeign: 0,
      taxForeign: 0,
      pricesIncludeVat: false,
      totalForeign: unitPriceForeign,
      subtotalBase: totalBase,
      shippingBase: 0,
      taxBase: 0,
      totalBase,
      shipFromWarehouseId: warehouse.id,
      shippedAt: new Date(),
      lines: {
        create: [
          {
            productId: product.id,
            sku: product.sku,
            description: product.name,
            qty: 1,
            unitPriceForeign,
            unitPriceBase,
            totalForeign: unitPriceForeign,
            totalBase,
          },
        ],
      },
    },
  })

  console.log(JSON.stringify({
    orderId: order.id,
    expectedUnitAmount: unitPriceForeign,
  }))
}

async function seedMixedRateRefundScenario() {
  const suffix = uniqueSuffix()
  await seedAccountingSettings()
  const warehouse = await ensureDefaultWarehouse()
  const customer = await db.customer.create({
    data: {
      firstName: 'Mixed',
      lastName: `Refund ${suffix}`,
      email: `mixed-refund-${suffix}@example.com`,
      active: true,
    },
  })
  const standardRate = await db.taxRate.create({
    data: {
      name: `Mixed Refund Standard ${suffix}`,
      rate: 0.2,
      type: 'VAT',
      taxCategory: 'STANDARD',
      usedFor: 'SALES',
      accountingTaxType: 'STANDARD20',
      active: true,
    },
  })
  const reducedRate = await db.taxRate.create({
    data: {
      name: `Mixed Refund Reduced ${suffix}`,
      rate: 0.05,
      type: 'VAT',
      taxCategory: 'REDUCED',
      usedFor: 'SALES',
      accountingTaxType: 'REDUCED5',
      active: true,
    },
  })
  const standardProduct = await db.product.create({
    data: {
      sku: `E2E-MIXED-STD-${suffix}`,
      name: `Mixed Refund Standard Product ${suffix}`,
      type: 'SIMPLE',
      lifecycleStatus: 'ACTIVE',
      salesPriceBase: 12,
      salesPriceTaxInclusive: false,
      taxCategory: 'STANDARD',
      stockUnit: 'pcs',
      oversellAllowed: false,
      active: true,
    },
  })
  const reducedProduct = await db.product.create({
    data: {
      sku: `E2E-MIXED-RED-${suffix}`,
      name: `Mixed Refund Reduced Product ${suffix}`,
      type: 'SIMPLE',
      lifecycleStatus: 'ACTIVE',
      salesPriceBase: 8,
      salesPriceTaxInclusive: false,
      taxCategory: 'REDUCED',
      stockUnit: 'pcs',
      oversellAllowed: false,
      active: true,
    },
  })

  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SO-MIXED-${suffix}`,
      externalOrderNumber: `MIXED-${suffix}`,
      status: 'SHIPPED',
      currency: 'GBP',
      fxRateToBase: 1,
      customerId: customer.id,
      customerName: `${customer.firstName} ${customer.lastName}`,
      customerEmail: customer.email,
      billingAddress: { country: 'GB' } as never,
      shippingAddress: { country: 'GB' } as never,
      subtotalForeign: 20,
      shippingForeign: 0,
      taxRateName: standardRate.name,
      taxRatePercent: 0.2,
      taxForeign: 2.8,
      pricesIncludeVat: false,
      totalForeign: 22.8,
      subtotalBase: 20,
      shippingBase: 0,
      taxBase: 2.8,
      totalBase: 22.8,
      shipFromWarehouseId: warehouse.id,
      shippedAt: new Date(),
      lines: {
        create: [
          {
            productId: standardProduct.id,
            sku: standardProduct.sku,
            description: standardProduct.name,
            qty: 1,
            unitPriceForeign: 12,
            unitPriceBase: 12,
            taxRateId: standardRate.id,
            taxForeign: 2.4,
            taxBase: 2.4,
            totalForeign: 12,
            totalBase: 12,
          },
          {
            productId: reducedProduct.id,
            sku: reducedProduct.sku,
            description: reducedProduct.name,
            qty: 1,
            unitPriceForeign: 8,
            unitPriceBase: 8,
            taxRateId: reducedRate.id,
            taxForeign: 0.4,
            taxBase: 0.4,
            totalForeign: 8,
            totalBase: 8,
          },
        ],
      },
    },
  })

  console.log(JSON.stringify({
    orderId: order.id,
    expectedTaxTypes: ['STANDARD20', 'REDUCED5'],
  }))
}

async function inspectFxRefundScenario(orderId: string) {
  const refund = await db.salesOrderRefund.findFirst({
    where: { orderId },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      lines: {
        select: {
          unitPriceForeign: true,
          unitPriceBase: true,
          totalForeign: true,
          totalBase: true,
        },
      },
    },
  })

  const creditNoteLog = refund
    ? await db.accountingSyncLog.findFirst({
        where: {
          connector: 'xero',
          type: 'CREDIT_NOTE',
          referenceType: 'SalesOrderRefund',
          referenceId: refund.id,
        },
        orderBy: { createdAt: 'desc' },
        select: { payload: true },
      })
    : null

  const payload = creditNoteLog?.payload as {
    currency?: string
    lines?: Array<{ description?: string; quantity?: number; unitAmount?: number }>
  } | null

  console.log(JSON.stringify({
    refundLine: refund?.lines[0]
      ? {
          unitPriceForeign: Number(refund.lines[0].unitPriceForeign),
          unitPriceBase: Number(refund.lines[0].unitPriceBase),
          totalForeign: Number(refund.lines[0].totalForeign),
          totalBase: Number(refund.lines[0].totalBase),
        }
      : null,
    creditNoteCurrency: payload?.currency ?? null,
    creditNoteLines: Array.isArray(payload?.lines)
      ? payload.lines.map((line) => ({
          description: line.description ?? null,
          quantity: Number(line.quantity ?? 0),
          unitAmount: Number(line.unitAmount ?? 0),
        }))
      : [],
  }))
}

async function inspectCreditNoteScenario(orderId: string) {
  const refund = await db.salesOrderRefund.findFirst({
    where: { orderId },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  })

  const creditNoteLog = refund
    ? await db.accountingSyncLog.findFirst({
        where: {
          connector: 'xero',
          type: 'CREDIT_NOTE',
          referenceType: 'SalesOrderRefund',
          referenceId: refund.id,
        },
        orderBy: { createdAt: 'desc' },
        select: { payload: true },
      })
    : null

  const payload = creditNoteLog?.payload as {
    lines?: Array<{ description?: string; quantity?: number; unitAmount?: number; taxType?: string; accountCode?: string }>
    lineAmountsIncludeTax?: boolean
  } | null

  console.log(JSON.stringify({
    lineAmountsIncludeTax: typeof payload?.lineAmountsIncludeTax === 'boolean' ? payload.lineAmountsIncludeTax : null,
    lines: Array.isArray(payload?.lines)
      ? payload.lines.map((line) => ({
          description: line.description ?? null,
          quantity: Number(line.quantity ?? 0),
          unitAmount: Number(line.unitAmount ?? 0),
          taxType: line.taxType ?? null,
          accountCode: line.accountCode ?? null,
        }))
      : [],
  }))
}

async function syncWcShippingRefundScenario() {
  const suffix = uniqueSuffix()
  await seedAccountingSettings()
  await upsertSetting('wc_webhook_secret', 'e2e-webhook-secret')
  await upsertSetting('wc_initial_import_completed', 'true')
  const warehouse = await ensureDefaultWarehouse()
  const customer = await db.customer.create({
    data: {
      firstName: 'Shipping',
      lastName: `Refund ${suffix}`,
      email: `shipping-refund-${suffix}@example.com`,
      active: true,
    },
  })

  const externalOrderId = Math.floor(Date.now() / 1000)
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SO-WC-SHIPPING-${suffix}`,
      externalOrderNumber: `WC-SHIPPING-${suffix}`,
      status: 'SHIPPED',
      currency: 'GBP',
      fxRateToBase: 1,
      customerId: customer.id,
      customerName: `${customer.firstName} ${customer.lastName}`,
      customerEmail: customer.email,
      billingAddress: { country: 'GB' } as never,
      shippingAddress: { country: 'GB' } as never,
      subtotalForeign: 20,
      shippingForeign: 10,
      taxForeign: 6,
      pricesIncludeVat: false,
      totalForeign: 36,
      subtotalBase: 20,
      shippingBase: 10,
      taxBase: 6,
      totalBase: 36,
      shipFromWarehouseId: warehouse.id,
      shippedAt: new Date(),
      shoppingLinks: {
        create: {
          connector: 'woocommerce',
          externalOrderId: String(externalOrderId),
          externalOrderNumber: `WC-SHIPPING-${suffix}`,
        },
      },
    },
  })

  const wcRefund: WcRefund = {
    id: externalOrderId + 1,
    parent_id: externalOrderId,
    date_created: new Date().toISOString(),
    date_created_gmt: new Date().toISOString(),
    amount: '10.00',
    reason: 'Shipping refunded',
    refunded_by: 1,
    refunded_payment: true,
    meta_data: [],
    line_items: [],
    shipping_lines: [
      {
        id: externalOrderId + 2,
        method_title: 'Tracked 24',
        method_id: 'flat_rate',
        total: '10.00',
        total_tax: '0.00',
        taxes: [],
      },
    ],
  }

  console.log(JSON.stringify({
    orderId: order.id,
    webhookSecret: 'e2e-webhook-secret',
    webhookBody: JSON.stringify(wcRefund),
  }))
}

async function importWcFeeScenario() {
  const suffix = uniqueSuffix()
  await seedAccountingSettings()

  const product = await db.product.create({
    data: {
      sku: `E2E-WC-FEE-${suffix}`,
      name: `WC Fee Product ${suffix}`,
      type: 'SIMPLE',
      lifecycleStatus: 'ACTIVE',
      salesPriceBase: 10,
      salesPriceTaxInclusive: false,
      taxCategory: 'STANDARD',
      stockUnit: 'pcs',
      oversellAllowed: false,
      active: true,
    },
  })

  const standardTaxRate = await db.taxRate.create({
    data: {
      name: `E2E Standard Rate ${suffix}`,
      rate: 0.2,
      type: 'VAT',
      taxCategory: 'STANDARD',
      usedFor: 'BOTH',
      accountingTaxType: 'STANDARD20',
      active: true,
    },
  })
  const reducedTaxRate = await db.taxRate.create({
    data: {
      name: `E2E Reduced Rate ${suffix}`,
      rate: 0.05,
      type: 'VAT',
      taxCategory: 'REDUCED',
      usedFor: 'BOTH',
      accountingTaxType: 'REDUCED5',
      active: true,
    },
  })

  const standardExternalRateId = String(Math.floor(Date.now() % 1_000_000))
  const reducedExternalRateId = String((Math.floor(Date.now() % 1_000_000)) + 1)

  await db.$transaction(async (tx) => {
    await lockStorefrontMappingWrites(tx)
    await tx.shoppingTaxRateMapping.createMany({
      data: [
        {
          connector: 'woocommerce',
          externalTaxRateId: standardExternalRateId,
          externalName: 'Standard',
          externalCountry: 'GB',
          externalRatePct: 20,
          externalClass: '',
          taxRateId: standardTaxRate.id,
        },
        {
          connector: 'woocommerce',
          externalTaxRateId: reducedExternalRateId,
          externalName: 'Reduced',
          externalCountry: 'GB',
          externalRatePct: 5,
          externalClass: 'reduced-rate',
          taxRateId: reducedTaxRate.id,
        },
      ],
    })
  })

  const externalOrderId = Math.floor(Date.now() / 1000)
  const wcOrder: WcFullOrder = {
    id: externalOrderId,
    parent_id: 0,
    number: `WC-FEE-${suffix}`,
    order_key: `wc_order_${suffix}`,
    created_via: 'checkout',
    version: '9.0.0',
    status: 'processing',
    currency: 'GBP',
    date_created: new Date().toISOString(),
    date_created_gmt: new Date().toISOString(),
    date_modified: new Date().toISOString(),
    date_modified_gmt: new Date().toISOString(),
    discount_total: '0',
    discount_tax: '0',
    shipping_total: '10',
    shipping_tax: '2',
    cart_tax: '2.25',
    total: '29.25',
    total_tax: '4.25',
    prices_include_tax: false,
    customer_id: 0,
    customer_ip_address: '127.0.0.1',
    customer_note: '',
    billing: {
      first_name: 'Woo',
      last_name: 'Fee',
      company: '',
      address_1: '1 Test Street',
      address_2: '',
      city: 'London',
      state: '',
      postcode: 'SW1A 1AA',
      country: 'GB',
      email: `wc-fee-${suffix}@example.com`,
      phone: '',
    },
    shipping: {
      first_name: 'Woo',
      last_name: 'Fee',
      company: '',
      address_1: '1 Test Street',
      address_2: '',
      city: 'London',
      state: '',
      postcode: 'SW1A 1AA',
      country: 'GB',
      phone: '',
    },
    payment_method: 'bacs',
    payment_method_title: 'Direct bank transfer',
    transaction_id: '',
    date_paid: null,
    date_paid_gmt: null,
    date_completed: null,
    date_completed_gmt: null,
    cart_hash: `hash-${suffix}`,
    meta_data: [],
    line_items: [
      {
        id: externalOrderId + 1,
        name: product.name,
        product_id: externalOrderId + 10,
        variation_id: 0,
        quantity: 1,
        tax_class: '',
        subtotal: '10',
        subtotal_tax: '2',
        total: '10',
        total_tax: '2',
        taxes: [{ id: Number(standardExternalRateId), total: '2', subtotal: '2' }],
        meta_data: [],
        sku: product.sku,
        price: 10,
      },
    ],
    tax_lines: [
      {
        id: externalOrderId + 2,
        rate_code: 'GB-STD-20',
        rate_id: Number(standardExternalRateId),
        label: 'Standard',
        compound: false,
        tax_total: '2',
        shipping_tax_total: '2',
      },
      {
        id: externalOrderId + 3,
        rate_code: 'GB-RED-5',
        rate_id: Number(reducedExternalRateId),
        label: 'Reduced',
        compound: false,
        tax_total: '0.25',
        shipping_tax_total: '0',
      },
    ],
    shipping_lines: [
      {
        id: externalOrderId + 4,
        method_title: 'Tracked 24',
        method_id: 'flat_rate',
        total: '10',
        total_tax: '2',
        taxes: [{ id: Number(standardExternalRateId), total: '2' }],
      },
    ],
    fee_lines: [
      {
        id: externalOrderId + 5,
        name: 'Handling Fee',
        tax_class: 'reduced-rate',
        total: '5',
        total_tax: '0.25',
        taxes: [{ id: Number(reducedExternalRateId), total: '0.25' }],
      },
    ],
    coupon_lines: [],
    refunds: [],
  }

  // o3d-tj6v r5: the fixture builds its own WooCommerce payloads, so there is no `?status=`
  // query behind them and the default gate would judge them against whatever the fixture
  // database's "Import order statuses" setting happens to be. Preauthorised: the fixture IS
  // the status filter for its own orders.
  const result = await importWcOrder(wcOrder, { createAdmission: 'preauthorised-by-status-query' })
  if (!result.success || !result.orderId) {
    throw new Error(result.error ?? 'Failed to import WC fee order')
  }

  console.log(JSON.stringify({
    orderId: result.orderId,
    feeDescription: 'Handling Fee',
  }))
}

async function inspectWcFeeScenario(orderId: string) {
  const order = await db.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      shippingForeign: true,
      taxForeign: true,
      lines: {
        orderBy: { description: 'asc' },
        select: {
          description: true,
          qty: true,
          unitPriceForeign: true,
          taxForeign: true,
          totalForeign: true,
        },
      },
    },
  })

  const invoiceLog = await db.accountingSyncLog.findFirst({
    where: {
      connector: 'xero',
      type: 'SALES_INVOICE',
      referenceType: 'SalesOrder',
      referenceId: orderId,
    },
    orderBy: { createdAt: 'desc' },
    select: { payload: true },
  })

  const payload = invoiceLog?.payload as {
    shippingAmount?: number
    shippingTaxType?: string
    lines?: Array<{ description?: string; quantity?: number; unitAmount?: number; taxType?: string }>
  } | null

  console.log(JSON.stringify({
    shippingForeign: Number(order.shippingForeign),
    taxForeign: Number(order.taxForeign),
    orderLines: order.lines.map((line) => ({
      description: line.description,
      qty: Number(line.qty),
      unitPriceForeign: Number(line.unitPriceForeign),
      taxForeign: Number(line.taxForeign),
      totalForeign: Number(line.totalForeign),
    })),
    invoicePayload: {
      shippingAmount: Number(payload?.shippingAmount ?? 0),
      shippingTaxType: payload?.shippingTaxType ?? null,
      lines: Array.isArray(payload?.lines)
        ? payload.lines.map((line) => ({
            description: line.description ?? null,
            quantity: Number(line.quantity ?? 0),
            unitAmount: Number(line.unitAmount ?? 0),
            taxType: line.taxType ?? null,
          }))
        : [],
    },
  }))
}

async function inspectSalesInvoice(orderId: string) {
  const invoiceLog = await db.accountingSyncLog.findFirst({
    where: {
      connector: 'xero',
      type: 'SALES_INVOICE',
      referenceType: 'SalesOrder',
      referenceId: orderId,
    },
    orderBy: { createdAt: 'desc' },
    select: { payload: true },
  })

  const payload = invoiceLog?.payload as {
    currency?: string
    shippingAmount?: number
    discountAmount?: number
    lineAmountsIncludeTax?: boolean
    lines?: Array<{
      description?: string
      quantity?: number
      unitAmount?: number
      discountAmount?: number
      taxType?: string
    }>
  } | null

  console.log(JSON.stringify({
    currency: payload?.currency ?? null,
    shippingAmount: Number(payload?.shippingAmount ?? 0),
    discountAmount: Number(payload?.discountAmount ?? 0),
    lineAmountsIncludeTax: typeof payload?.lineAmountsIncludeTax === 'boolean' ? payload.lineAmountsIncludeTax : null,
    lines: Array.isArray(payload?.lines)
      ? payload.lines.map((line) => ({
          description: line.description ?? null,
          quantity: Number(line.quantity ?? 0),
          unitAmount: Number(line.unitAmount ?? 0),
          discountAmount: Number(line.discountAmount ?? 0),
          taxType: line.taxType ?? null,
        }))
      : [],
  }))
}

async function seedWcFxCogsFlowScenario() {
  const suffix = uniqueSuffix()
  const externalOrderId = Math.floor((Date.now() % 1_000_000_000) + Math.random() * 1000)
  const fxRate = 150
  const orderedAt = new Date()
  const productUnitPriceForeign = 1500
  const productQty = 2
  const shippingForeign = 750
  const cogsUnitBase = 4.25

  await seedAccountingSettings()

  await db.currency.upsert({
    where: { code: 'JPY' },
    update: {
      name: 'Japanese Yen',
      symbol: 'JPY',
      symbolPosition: 'PREFIX',
      active: true,
    },
    create: {
      code: 'JPY',
      name: 'Japanese Yen',
      symbol: 'JPY',
      symbolPosition: 'PREFIX',
      active: true,
    },
  })
  await db.fxRate.create({
    data: {
      fromCurrency: 'GBP',
      toCurrency: 'JPY',
      rate: fxRate,
      fetchedAt: new Date(orderedAt.getTime() - 60_000),
    },
  })

  const warehouse = await db.warehouse.create({
    data: {
      code: `WCFX-${suffix.slice(-6).toUpperCase()}`,
      name: `WC FX ${suffix}`,
      type: 'STANDARD',
      availableForSale: true,
      syncToStore: true,
      isDefault: true,
      active: true,
    },
  })

  const product = await db.product.create({
    data: {
      sku: `E2E-WC-FX-COGS-${suffix}`,
      name: `WC FX COGS Product ${suffix}`,
      type: 'SIMPLE',
      lifecycleStatus: 'ACTIVE',
      salesPriceBase: productUnitPriceForeign / fxRate,
      salesPriceTaxInclusive: false,
      taxCategory: 'STANDARD',
      stockUnit: 'pcs',
      oversellAllowed: false,
      active: true,
    },
  })

  await db.stockLevel.create({
    data: {
      productId: product.id,
      warehouseId: warehouse.id,
      quantity: productQty,
      reservedQty: 0,
    },
  })
  await db.costLayer.create({
    data: {
      productId: product.id,
      warehouseId: warehouse.id,
      receivedQty: productQty,
      remainingQty: productQty,
      unitCostBase: cogsUnitBase,
      receivedAt: new Date(orderedAt.getTime() - 120_000),
      isOpeningStock: true,
    },
  })

  const wcOrder: WcFullOrder = {
    id: externalOrderId,
    parent_id: 0,
    number: `WC-FX-COGS-${suffix}`,
    order_key: `wc_order_${suffix}`,
    created_via: 'checkout',
    version: '9.0.0',
    status: 'processing',
    currency: 'JPY',
    date_created: orderedAt.toISOString(),
    date_created_gmt: orderedAt.toISOString(),
    date_modified: orderedAt.toISOString(),
    date_modified_gmt: orderedAt.toISOString(),
    discount_total: '0',
    discount_tax: '0',
    shipping_total: String(shippingForeign),
    shipping_tax: '0',
    cart_tax: '0',
    total: String(productUnitPriceForeign * productQty + shippingForeign),
    total_tax: '0',
    prices_include_tax: false,
    customer_id: 0,
    customer_ip_address: '127.0.0.1',
    customer_note: '',
    billing: {
      first_name: 'Woo',
      last_name: 'FX COGS',
      company: '',
      address_1: '1 Test Street',
      address_2: '',
      city: 'Tokyo',
      state: '',
      postcode: '100-0001',
      country: 'JP',
      email: `wc-fx-cogs-${suffix}@example.com`,
      phone: '',
    },
    shipping: {
      first_name: 'Woo',
      last_name: 'FX COGS',
      company: '',
      address_1: '1 Test Street',
      address_2: '',
      city: 'Tokyo',
      state: '',
      postcode: '100-0001',
      country: 'JP',
      phone: '',
    },
    payment_method: 'stripe',
    payment_method_title: 'Credit card',
    transaction_id: `txn-${suffix}`,
    date_paid: orderedAt.toISOString(),
    date_paid_gmt: orderedAt.toISOString(),
    date_completed: null,
    date_completed_gmt: null,
    cart_hash: `hash-${suffix}`,
    meta_data: [],
    line_items: [
      {
        id: externalOrderId + 1,
        name: product.name,
        product_id: externalOrderId + 10,
        variation_id: 0,
        quantity: productQty,
        tax_class: '',
        subtotal: String(productUnitPriceForeign * productQty),
        subtotal_tax: '0',
        total: String(productUnitPriceForeign * productQty),
        total_tax: '0',
        taxes: [],
        meta_data: [],
        sku: product.sku,
        price: productUnitPriceForeign,
      },
    ],
    tax_lines: [],
    shipping_lines: [
      {
        id: externalOrderId + 2,
        method_title: 'International Courier',
        method_id: 'flat_rate',
        total: String(shippingForeign),
        total_tax: '0',
        taxes: [],
      },
    ],
    fee_lines: [],
    coupon_lines: [],
    refunds: [],
  }

  // o3d-tj6v r5: the fixture builds its own WooCommerce payloads, so there is no `?status=`
  // query behind them and the default gate would judge them against whatever the fixture
  // database's "Import order statuses" setting happens to be. Preauthorised: the fixture IS
  // the status filter for its own orders.
  const result = await importWcOrder(wcOrder, { createAdmission: 'preauthorised-by-status-query' })
  if (!result.success || !result.orderId) {
    throw new Error(result.error ?? 'Failed to import WC FX COGS order')
  }

  const invoiceLog = await db.accountingSyncLog.findFirst({
    where: {
      connector: 'xero',
      type: 'SALES_INVOICE',
      referenceType: 'SalesOrder',
      referenceId: result.orderId,
    },
    select: { id: true },
  })
  if (!invoiceLog) {
    throw new Error('Expected imported WooCommerce order to queue a Xero sales invoice')
  }

  console.log(JSON.stringify({
    orderId: result.orderId,
    sku: product.sku,
    warehouseId: warehouse.id,
    expected: {
      currency: 'JPY',
      fxRateToBase: fxRate,
      lineUnitForeign: productUnitPriceForeign,
      lineUnitBase: productUnitPriceForeign / fxRate,
      subtotalForeign: productUnitPriceForeign * productQty,
      subtotalBase: (productUnitPriceForeign * productQty) / fxRate,
      shippingForeign,
      shippingBase: shippingForeign / fxRate,
      totalForeign: productUnitPriceForeign * productQty + shippingForeign,
      totalBase: (productUnitPriceForeign * productQty + shippingForeign) / fxRate,
      cogsBase: productQty * cogsUnitBase,
      revenueBase: (productUnitPriceForeign * productQty + shippingForeign) / fxRate,
    },
  }))
}

async function shipAndBatchWcFxCogsFlowScenario(orderId: string) {
  let shipment = await db.shipment.findFirst({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })

  if (!shipment) {
    const allocations = await db.orderAllocation.findMany({
      where: { orderId },
      select: {
        lineId: true,
        productId: true,
        warehouseId: true,
        qty: true,
      },
      orderBy: { createdAt: 'asc' },
    })
    if (allocations.length === 0) throw new Error('No allocations available to ship')
    const warehouseIds = [...new Set(allocations.map((allocation) => allocation.warehouseId))]
    if (warehouseIds.length !== 1) throw new Error('Fixture expected a single allocated warehouse')
    shipment = await db.shipment.create({
      data: {
        orderId,
        warehouseId: warehouseIds[0],
        status: 'PENDING',
        lines: {
          create: allocations.map((allocation) => ({
            lineId: allocation.lineId,
            productId: allocation.productId,
            qty: allocation.qty,
          })),
        },
      },
      select: { id: true },
    })
  }

  const { consumeFifoLayersStrict, refreshSalesOrderLineCogs } = await import('../lib/cost-layers.ts')
  await db.$transaction(async (tx) => {
    const lockedShipment = await tx.shipment.findUniqueOrThrow({
      where: { id: shipment.id },
      include: {
        lines: {
          select: {
            id: true,
            lineId: true,
            productId: true,
            qty: true,
          },
        },
        warehouse: { select: { code: true } },
      },
    })

    if (lockedShipment.status === 'SHIPPED') return

    await tx.shipment.update({
      where: { id: shipment.id },
      data: {
        status: 'SHIPPED',
        shippedAt: new Date(),
        trackingNumber: `FX-${orderId.slice(0, 8)}`,
        shippingService: 'International Courier',
      },
    })

    let totalShipmentCogs = toDecimal(0)
    for (const line of lockedShipment.lines) {
      const qty = Number(line.qty)
      await tx.stockLevel.updateMany({
        where: { productId: line.productId, warehouseId: lockedShipment.warehouseId },
        data: { reservedQty: { decrement: qty } },
      })
      await tx.stockLevel.updateMany({
        where: { productId: line.productId, warehouseId: lockedShipment.warehouseId },
        data: { quantity: { decrement: qty } },
      })
      const movement = await tx.stockMovement.create({
        data: {
          type: 'SALE_DISPATCH',
          productId: line.productId,
          fromWarehouseId: lockedShipment.warehouseId,
          qty,
          note: `Dispatched for order - shipment from ${lockedShipment.warehouse.code}`,
          referenceType: 'SalesOrder',
          referenceId: orderId,
        },
        select: { id: true },
      })
      const { consumed, totalCost } = await consumeFifoLayersStrict(
        tx,
        line.productId,
        lockedShipment.warehouseId,
        qty,
      )
      totalShipmentCogs = addMoney(totalShipmentCogs, totalCost)
      await tx.cogsEntry.createMany({
        data: consumed.map((entry) => ({
          costLayerId: entry.costLayerId,
          movementId: movement.id,
          qty: entry.qty.toNumber(),
          unitCostBase: entry.unitCostBase.toNumber(),
          totalCostBase: roundQuantity(multiplyMoney(entry.qty, entry.unitCostBase), 6).toNumber(),
        })),
      })
      await tx.shipmentLine.update({
        where: { id: line.id },
        data: {
          costLayerSnapshot: consumed.map((entry) => ({
            costLayerId: entry.costLayerId,
            qty: entry.qty.toNumber(),
            unitCostBase: entry.unitCostBase.toNumber(),
          })) as never,
        },
      })
    }

    await tx.shipment.update({
      where: { id: shipment.id },
      data: { cogsBatchAmount: roundQuantity(totalShipmentCogs, 2).toNumber() },
    })
    await refreshSalesOrderLineCogs(
      tx,
      lockedShipment.lines.map((line) => line.lineId),
    )
    await tx.salesOrder.update({
      where: { id: orderId },
      data: {
        status: 'SHIPPED',
        shippedAt: new Date(),
        trackingNumber: `FX-${orderId.slice(0, 8)}`,
      },
    })
  })

  await db.salesOrder.update({
    where: { id: orderId },
    data: {
      accountingInvoiceId: `xero-invoice-${orderId}`,
      accountingInvoiceConnector: 'xero', // o3d-j625 r3: whose document the id is
      invoicedAt: new Date(),
    },
  })

  const batchStartedAt = new Date()
  const { runDailyBatchSync } = await import('../lib/connectors/xero/daily-sync.ts')
  const batchResult = await runDailyBatchSync()

  console.log(JSON.stringify({
    shipmentId: shipment.id,
    batchStartedAt: batchStartedAt.toISOString(),
    batchResult,
  }))
}

function mapJournalLines(payload: unknown) {
  const lines = (payload as { lines?: Array<{
    accountCode?: string
    description?: string
    debit?: number
    credit?: number
  }> } | null)?.lines
  return Array.isArray(lines)
    ? lines.map((line) => ({
        accountCode: line.accountCode ?? null,
        description: line.description ?? null,
        debit: Number(line.debit ?? 0),
        credit: Number(line.credit ?? 0),
      }))
    : []
}

async function inspectWcFxCogsFlowScenario(orderId: string, logsSinceIso?: string) {
  const order = await db.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      status: true,
      currency: true,
      fxRateToBase: true,
      subtotalForeign: true,
      shippingForeign: true,
      taxForeign: true,
      totalForeign: true,
      subtotalBase: true,
      shippingBase: true,
      taxBase: true,
      totalBase: true,
      paidAt: true,
      accountingInvoiceId: true,
      revenueDeferredDate: true,
      unearnedRevenueAmount: true,
      inventoryAllocatedDate: true,
      allocationBatchAmount: true,
      lines: {
        select: {
          sku: true,
          qty: true,
          unitPriceForeign: true,
          unitPriceBase: true,
          totalForeign: true,
          totalBase: true,
          cogsBase: true,
        },
      },
      allocations: {
        select: {
          qty: true,
          costLayerSnapshot: true,
        },
      },
      shipments: {
        select: {
          status: true,
          cogsBatchAmount: true,
          revenueRecognizedAmount: true,
          shipmentJournalDate: true,
          lines: {
            select: {
              qty: true,
              costLayerSnapshot: true,
            },
          },
        },
      },
    },
  })

  const invoiceLog = await db.accountingSyncLog.findFirst({
    where: {
      connector: 'xero',
      type: 'SALES_INVOICE',
      referenceType: 'SalesOrder',
      referenceId: orderId,
    },
    orderBy: { createdAt: 'desc' },
    select: { payload: true },
  })

  const invoicePayload = invoiceLog?.payload as {
    currency?: string
    shippingAmount?: number
    lineAmountsIncludeTax?: boolean
    lines?: Array<{
      itemCode?: string
      description?: string
      quantity?: number
      unitAmount?: number
      accountCode?: string
      taxType?: string
    }>
  } | null

  const logsSince = logsSinceIso ? new Date(logsSinceIso) : null
  const dailyLogs = logsSince
    ? await db.accountingSyncLog.findMany({
        where: {
          connector: 'xero',
          type: {
            in: [
              'DAILY_BATCH_REVENUE_DEFERRAL',
              'DAILY_BATCH_INVENTORY_ALLOC',
              'DAILY_BATCH_GROUP_B',
            ],
          },
          createdAt: { gte: logsSince },
        },
        orderBy: { createdAt: 'asc' },
        select: { type: true, referenceId: true, payload: true },
      })
    : []

  const cogsEntries = await db.cogsEntry.findMany({
    where: {
      movement: {
        referenceType: 'SalesOrder',
        referenceId: orderId,
      },
    },
    select: {
      qty: true,
      unitCostBase: true,
      totalCostBase: true,
      costLayer: {
        select: {
          remainingQty: true,
        },
      },
    },
  })

  console.log(JSON.stringify({
    order: {
      status: order.status,
      currency: order.currency,
      fxRateToBase: Number(order.fxRateToBase),
      subtotalForeign: Number(order.subtotalForeign),
      shippingForeign: Number(order.shippingForeign),
      taxForeign: Number(order.taxForeign),
      totalForeign: Number(order.totalForeign),
      subtotalBase: Number(order.subtotalBase),
      shippingBase: Number(order.shippingBase),
      taxBase: Number(order.taxBase),
      totalBase: Number(order.totalBase),
      paid: !!order.paidAt,
      accountingInvoiceId: order.accountingInvoiceId,
      revenueDeferred: !!order.revenueDeferredDate,
      unearnedRevenueAmount: Number(order.unearnedRevenueAmount ?? 0),
      inventoryAllocated: !!order.inventoryAllocatedDate,
      allocationBatchAmount: Number(order.allocationBatchAmount ?? 0),
    },
    lines: order.lines.map((line) => ({
      sku: line.sku,
      qty: Number(line.qty),
      unitPriceForeign: Number(line.unitPriceForeign),
      unitPriceBase: Number(line.unitPriceBase),
      totalForeign: Number(line.totalForeign),
      totalBase: Number(line.totalBase),
      cogsBase: line.cogsBase == null ? null : Number(line.cogsBase),
    })),
    allocations: order.allocations.map((allocation) => ({
      qty: Number(allocation.qty),
      snapshot: allocation.costLayerSnapshot ?? [],
    })),
    shipments: order.shipments.map((shipment) => ({
      status: shipment.status,
      cogsBatchAmount: shipment.cogsBatchAmount == null ? null : Number(shipment.cogsBatchAmount),
      revenueRecognizedAmount: shipment.revenueRecognizedAmount == null ? null : Number(shipment.revenueRecognizedAmount),
      journaled: !!shipment.shipmentJournalDate,
      lines: shipment.lines.map((line) => ({
        qty: Number(line.qty),
        snapshot: line.costLayerSnapshot ?? [],
      })),
    })),
    invoicePayload: {
      currency: invoicePayload?.currency ?? null,
      shippingAmount: Number(invoicePayload?.shippingAmount ?? 0),
      lineAmountsIncludeTax: typeof invoicePayload?.lineAmountsIncludeTax === 'boolean' ? invoicePayload.lineAmountsIncludeTax : null,
      lines: Array.isArray(invoicePayload?.lines)
        ? invoicePayload.lines.map((line) => ({
            itemCode: line.itemCode ?? null,
            description: line.description ?? null,
            quantity: Number(line.quantity ?? 0),
            unitAmount: Number(line.unitAmount ?? 0),
            accountCode: line.accountCode ?? null,
            taxType: line.taxType ?? null,
          }))
        : [],
    },
    cogsEntries: cogsEntries.map((entry) => ({
      qty: Number(entry.qty),
      unitCostBase: Number(entry.unitCostBase),
      totalCostBase: Number(entry.totalCostBase),
      remainingQty: Number(entry.costLayer.remainingQty),
    })),
    dailyLogs: dailyLogs.map((log) => ({
      type: log.type,
      referenceId: log.referenceId,
      lines: mapJournalLines(log.payload),
      orderDeferrals: ((log.payload as { orderDeferrals?: Array<{ orderId?: string; amount?: number }> } | null)?.orderDeferrals ?? [])
        .map((deferral) => ({
          orderId: deferral.orderId ?? null,
          amount: Number(deferral.amount ?? 0),
        })),
    })),
  }))
}

async function importWcDiscountScenario() {
  const suffix = uniqueSuffix()
  await seedAccountingSettings()

  const product = await db.product.create({
    data: {
      sku: `E2E-WC-DISC-${suffix}`,
      name: `WC Discount Product ${suffix}`,
      type: 'SIMPLE',
      lifecycleStatus: 'ACTIVE',
      salesPriceBase: 10,
      salesPriceTaxInclusive: false,
      taxCategory: 'STANDARD',
      stockUnit: 'pcs',
      oversellAllowed: false,
      active: true,
    },
  })

  const standardTaxRate = await db.taxRate.create({
    data: {
      name: `E2E WC Discount Standard ${suffix}`,
      rate: 0.2,
      type: 'VAT',
      taxCategory: 'STANDARD',
      usedFor: 'BOTH',
      accountingTaxType: 'STANDARD20',
      active: true,
    },
  })

  const standardExternalRateId = String(Math.floor(Date.now() % 1_000_000))
  await db.$transaction(async (tx) => {
    await lockStorefrontMappingWrites(tx)
    await tx.shoppingTaxRateMapping.create({
      data: {
        connector: 'woocommerce',
        externalTaxRateId: standardExternalRateId,
        externalName: 'Standard',
        externalCountry: 'GB',
        externalRatePct: 20,
        externalClass: '',
        taxRateId: standardTaxRate.id,
      },
    })
  })

  const externalOrderId = Math.floor(Date.now() / 1000)
  const wcOrder: WcFullOrder = {
    id: externalOrderId,
    parent_id: 0,
    number: `WC-DISC-${suffix}`,
    order_key: `wc_order_${suffix}`,
    created_via: 'checkout',
    version: '9.0.0',
    status: 'processing',
    currency: 'GBP',
    date_created: new Date().toISOString(),
    date_created_gmt: new Date().toISOString(),
    date_modified: new Date().toISOString(),
    date_modified_gmt: new Date().toISOString(),
    discount_total: '0',
    discount_tax: '0',
    shipping_total: '0',
    shipping_tax: '0',
    cart_tax: '2',
    total: '10',
    total_tax: '2',
    prices_include_tax: false,
    customer_id: 0,
    customer_ip_address: '127.0.0.1',
    customer_note: '',
    billing: {
      first_name: 'Woo',
      last_name: 'Discount',
      company: '',
      address_1: '1 Test Street',
      address_2: '',
      city: 'London',
      state: '',
      postcode: 'SW1A 1AA',
      country: 'GB',
      email: `wc-discount-${suffix}@example.com`,
      phone: '',
    },
    shipping: {
      first_name: 'Woo',
      last_name: 'Discount',
      company: '',
      address_1: '1 Test Street',
      address_2: '',
      city: 'London',
      state: '',
      postcode: 'SW1A 1AA',
      country: 'GB',
      phone: '',
    },
    payment_method: 'bacs',
    payment_method_title: 'Direct bank transfer',
    transaction_id: '',
    date_paid: null,
    date_paid_gmt: null,
    date_completed: null,
    date_completed_gmt: null,
    cart_hash: `hash-${suffix}`,
    meta_data: [],
    line_items: [
      {
        id: externalOrderId + 1,
        name: product.name,
        product_id: externalOrderId + 10,
        variation_id: 0,
        quantity: 1,
        tax_class: '',
        subtotal: '12',
        subtotal_tax: '2.4',
        total: '10',
        total_tax: '2',
        taxes: [{ id: Number(standardExternalRateId), total: '2', subtotal: '2.4' }],
        meta_data: [],
        sku: product.sku,
        price: 12,
      },
    ],
    tax_lines: [
      {
        id: externalOrderId + 2,
        rate_code: 'GB-STD-20',
        rate_id: Number(standardExternalRateId),
        label: 'Standard',
        compound: false,
        tax_total: '2',
        shipping_tax_total: '0',
      },
    ],
    shipping_lines: [],
    fee_lines: [],
    coupon_lines: [],
    refunds: [],
  }

  // o3d-tj6v r5: the fixture builds its own WooCommerce payloads, so there is no `?status=`
  // query behind them and the default gate would judge them against whatever the fixture
  // database's "Import order statuses" setting happens to be. Preauthorised: the fixture IS
  // the status filter for its own orders.
  const result = await importWcOrder(wcOrder, { createAdmission: 'preauthorised-by-status-query' })
  if (!result.success || !result.orderId) {
    throw new Error(result.error ?? 'Failed to import WC discount order')
  }

  console.log(JSON.stringify({
    orderId: result.orderId,
    productDescription: product.name,
    expectedLineDiscountAmount: 2,
  }))
}

async function seedDailyBatchDiscountScenario() {
  const suffix = uniqueSuffix()
  await seedAccountingSettings()

  const customer = await db.customer.create({
    data: {
      firstName: 'Daily',
      lastName: `Batch ${suffix}`,
      email: `daily-batch-${suffix}@example.com`,
      active: true,
    },
  })

  const manualOrder = await db.salesOrder.create({
    data: {
      orderNumber: `SO-MANUAL-BATCH-${suffix}`,
      status: 'PROCESSING',
      currency: 'GBP',
      fxRateToBase: 1,
      customerId: customer.id,
      customerName: `${customer.firstName} ${customer.lastName}`,
      customerEmail: customer.email,
      subtotalForeign: 100,
      shippingForeign: 0,
      taxForeign: 16,
      pricesIncludeVat: true,
      totalForeign: 96,
      subtotalBase: 100,
      shippingBase: 0,
      taxBase: 16,
      totalBase: 96,
      discountAmount: 24,
      taxRatePercent: 0.2,
      paidAt: new Date(),
      accountingInvoiceId: `manual-${suffix}`,
      accountingInvoiceConnector: 'xero', // o3d-j625 r3: whose document the id is
    },
  })

  const wcOrder = await db.salesOrder.create({
    data: {
      orderNumber: `SO-WC-BATCH-${suffix}`,
      status: 'PROCESSING',
      currency: 'GBP',
      fxRateToBase: 1,
      customerId: customer.id,
      customerName: `${customer.firstName} ${customer.lastName}`,
      customerEmail: customer.email,
      subtotalForeign: 100,
      shippingForeign: 0,
      taxForeign: 15.2,
      pricesIncludeVat: true,
      totalForeign: 91.2,
      subtotalBase: 100,
      shippingBase: 0,
      taxBase: 15.2,
      totalBase: 91.2,
      discountAmount: 24,
      taxRatePercent: 0.2,
      paidAt: new Date(),
      accountingInvoiceId: `wc-${suffix}`,
      accountingInvoiceConnector: 'xero', // o3d-j625 r3: whose document the id is
      shoppingLinks: {
        create: {
          connector: 'woocommerce',
          externalOrderId: `wc-${suffix}`,
          externalOrderNumber: `WC-${suffix}`,
        },
      },
    },
  })

  console.log(JSON.stringify({
    manualOrderId: manualOrder.id,
    wcOrderId: wcOrder.id,
  }))
}

async function seedUnpaidDailyBatchOrder() {
  const suffix = uniqueSuffix()
  await seedAccountingSettings()

  const customer = await db.customer.create({
    data: {
      firstName: 'Unpaid',
      lastName: `Batch ${suffix}`,
      email: `unpaid-batch-${suffix}@example.com`,
      active: true,
    },
  })

  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SO-UNPAID-BATCH-${suffix}`,
      status: 'PROCESSING',
      currency: 'GBP',
      fxRateToBase: 1,
      customerId: customer.id,
      customerName: `${customer.firstName} ${customer.lastName}`,
      customerEmail: customer.email,
      subtotalForeign: 50,
      shippingForeign: 0,
      taxForeign: 10,
      pricesIncludeVat: false,
      totalForeign: 60,
      subtotalBase: 50,
      shippingBase: 0,
      taxBase: 10,
      totalBase: 60,
      discountAmount: 0,
      taxRatePercent: 0.2,
      paidAt: null,
      accountingInvoiceId: `unpaid-${suffix}`,
      accountingInvoiceConnector: 'xero', // o3d-j625 r3: whose document the id is
    },
  })

  console.log(JSON.stringify({
    unpaidOrderId: order.id,
  }))
}

async function runDailyBatchDiscountScenario() {
  const { runDailyBatchSync } = await import('../lib/connectors/xero/daily-sync.ts')
  const result = await runDailyBatchSync()
  console.log(JSON.stringify(result))
}

async function inspectDailyBatchDiscountScenario(manualOrderId: string, wcOrderId: string) {
  const orders = await db.salesOrder.findMany({
    where: { id: { in: [manualOrderId, wcOrderId] } },
    select: {
      id: true,
      unearnedRevenueAmount: true,
      revenueDeferredDate: true,
    },
    orderBy: { id: 'asc' },
  })

  console.log(JSON.stringify(orders.map((order) => ({
    id: order.id,
    unearnedRevenueAmount: Number(order.unearnedRevenueAmount ?? 0),
    revenueDeferred: !!order.revenueDeferredDate,
  }))))
}

async function main() {
  const [command, ...args] = process.argv.slice(2)

  switch (command) {
    case 'seed-manual-fx-order-ui':
      await seedManualFxOrderUiScenario()
      break
    case 'seed-fx-refund':
      await seedFxRefundScenario()
      break
    case 'seed-mixed-rate-refund':
      await seedMixedRateRefundScenario()
      break
    case 'sync-wc-shipping-refund':
      await syncWcShippingRefundScenario()
      break
    case 'inspect-fx-refund':
      if (!args[0]) throw new Error('inspect-fx-refund requires <orderId>')
      await inspectFxRefundScenario(args[0])
      break
    case 'inspect-credit-note':
      if (!args[0]) throw new Error('inspect-credit-note requires <orderId>')
      await inspectCreditNoteScenario(args[0])
      break
    case 'import-wc-fee-order':
      await importWcFeeScenario()
      break
    case 'inspect-wc-fee-order':
      if (!args[0]) throw new Error('inspect-wc-fee-order requires <orderId>')
      await inspectWcFeeScenario(args[0])
      break
    case 'inspect-sales-invoice':
      if (!args[0]) throw new Error('inspect-sales-invoice requires <orderId>')
      await inspectSalesInvoice(args[0])
      break
    case 'import-wc-discount-order':
      await importWcDiscountScenario()
      break
    case 'seed-daily-batch-discounts':
      await seedDailyBatchDiscountScenario()
      break
    case 'seed-unpaid-daily-batch-order':
      await seedUnpaidDailyBatchOrder()
      break
    case 'run-daily-batch-discounts':
      await runDailyBatchDiscountScenario()
      break
    case 'inspect-daily-batch-discounts':
      if (!args[0] || !args[1]) throw new Error('inspect-daily-batch-discounts requires <manualOrderId> <wcOrderId>')
      await inspectDailyBatchDiscountScenario(args[0], args[1])
      break
    case 'seed-wc-fx-cogs-flow':
      await seedWcFxCogsFlowScenario()
      break
    case 'ship-and-batch-wc-fx-cogs-flow':
      if (!args[0]) throw new Error('ship-and-batch-wc-fx-cogs-flow requires <orderId>')
      await shipAndBatchWcFxCogsFlowScenario(args[0])
      break
    case 'inspect-wc-fx-cogs-flow':
      if (!args[0]) throw new Error('inspect-wc-fx-cogs-flow requires <orderId> [logsSinceIso]')
      await inspectWcFxCogsFlowScenario(args[0], args[1])
      break
    default:
      throw new Error(
        'usage: tsx scripts/commerce-accounting-e2e-fixture.ts ' +
        '<seed-manual-fx-order-ui|seed-fx-refund|seed-mixed-rate-refund|sync-wc-shipping-refund|inspect-fx-refund|inspect-credit-note|import-wc-fee-order|inspect-wc-fee-order|inspect-sales-invoice|import-wc-discount-order|seed-daily-batch-discounts|seed-unpaid-daily-batch-order|run-daily-batch-discounts|inspect-daily-batch-discounts|seed-wc-fx-cogs-flow|ship-and-batch-wc-fx-cogs-flow|inspect-wc-fx-cogs-flow> [...]',
      )
  }
}

main()
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
  .finally(async () => {
    await db.$disconnect()
  })
