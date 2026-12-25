import { expect, test, type Page } from '@playwright/test'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../app/generated/prisma/client'

// A partly shipped order that is Processing or On Hold: Refund the rest, then Mark as shipped.
for (const held of ['PROCESSING', 'ON_HOLD'] as const) {
  test(`a partly shipped ${held} order is refunded and marked as shipped from the order page`, async ({ page }) => {
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
    const stamp = `${held}-${Date.now()}`
    const rate = await db.taxRate.create({ data: { name: `E2E zero ${stamp}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' } })
    try {
      const orderId = await partShippedOrder(db, stamp, held, rate.id)
      await page.goto(`/sales/${orderId}`)
      await expect(page.getByRole('button', { name: 'Mark as shipped' })).toHaveCount(0)
      await refundTheUnsentUnit(page)

      await expect(page.getByRole('button', { name: 'Mark as shipped' })).toBeVisible()
      if (held === 'PROCESSING') {
        await page.getByRole('button', { name: 'Allocate', exact: true }).click()
        await expect(page.getByRole('status').filter({ hasText: 'Nothing was allocated' })).toBeVisible()
      }
      let confirmText = ''
      page.once('dialog', (dialog) => { confirmText = dialog.message(); void dialog.accept() })
      await page.getByRole('button', { name: 'Mark as shipped' }).click()
      await expect(page.getByText('Shipped', { exact: true }).first()).toBeVisible()
      await expect.poll(async () => (await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('SHIPPED')
      expect(confirmText.includes('This releases the hold.')).toBe(held === 'ON_HOLD')
      // The parcel's tracking number is now the order's.
      expect((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).trackingNumber).toBe(`TRK-${stamp}`)
    } finally {
      // The order and its refund stay in the e2e database, as the other specs leave theirs.
      await db.taxRate.update({ where: { id: rate.id }, data: { active: false } })
      await db.$disconnect()
    }
  })
}

async function partShippedOrder(db: PrismaClient, stamp: string, status: 'PROCESSING' | 'ON_HOLD', taxRateId: string): Promise<string> {
  const warehouse = await db.warehouse.findUniqueOrThrow({ where: { code: 'CBG' } })
  const product = await db.product.create({ data: { sku: `E2E-PS-${stamp}`, name: `Part shipped ${stamp}` } })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `E2E-PS-${stamp}`, status, currency: 'GBP', fxRateToBase: 1, paidAt: new Date(), shipFromWarehouseId: warehouse.id,
      subtotalForeign: 20, totalForeign: 20, subtotalBase: 20, taxBase: 0, totalBase: 20,
      lines: { create: [{ productId: product.id, sku: product.sku, description: product.name, qty: 2, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 0, taxBase: 0, totalForeign: 20, totalBase: 20, taxRateId }] },
    },
    include: { lines: true },
  })
  await db.shipment.create({
    data: {
      orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(), trackingNumber: `TRK-${stamp}`,
      lines: { create: [{ lineId: order.lines[0]!.id, productId: product.id, qty: 1 }] },
    },
  })
  return order.id
}

async function refundTheUnsentUnit(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Refund$/ }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Process Refund' })
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('e.g. Customer request').fill('Not sending the rest')
  await dialog.getByTestId('refund-goods-came-back').getByLabel('No').check()
  await dialog.locator('input[type="number"]').first().fill('1')
  await dialog.getByRole('button', { name: 'Confirm Refund' }).click()
  await expect(dialog).toBeHidden()
}
