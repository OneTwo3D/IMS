import { expect, test } from '@playwright/test'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../app/generated/prisma/client'
import { createDraftSalesOrder, createSimpleProduct } from './helpers'

test.describe('detail navigation coverage', () => {
  test('loads a customer detail page from contacts and links back to its order', async ({ page }) => {
    const product = await createSimpleProduct(page)
    const { customerName, orderUrl } = await createDraftSalesOrder(page, { sku: product.sku })
    const orderId = orderUrl.split('/').pop()

    await page.goto('/sales/contacts')
    const customerLink = page.getByRole('link', { name: customerName, exact: true }).first()
    const customerHref = await customerLink.getAttribute('href')

    expect(customerHref).toBeTruthy()

    await page.goto(customerHref!)
    await expect(page.getByRole('heading', { name: customerName, exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: /orders \(\d+\)/i })).toBeVisible()

    const orderLink = page.locator(`a[href="/sales/${orderId}"]`).first()
    await expect(orderLink).toBeVisible()
  })

  test('purchase order detail: the column picker can be clicked and the order lines use a wide screen', async ({ page }) => {
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
    const stamp = Date.now()
    const supplier = await db.supplier.create({ data: { name: `E2E Layout Supplier ${stamp}`, currency: 'GBP' } })
    const product = await db.product.create({
      data: { sku: `E2E-LAYOUT-${stamp}`, barcode: `E2E${stamp}`, name: 'Stepper motor assembly with a pre-crimped wiring harness and mounting hardware, long descriptive name for layout' },
    })
    const po = await db.purchaseOrder.create({
      data: {
        reference: `PO-E2E-LAYOUT-${stamp}`, supplierId: supplier.id, status: 'DRAFT', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 10, subtotalBase: 10, totalForeign: 10, totalBase: 10,
        lines: { create: [{ productId: product.id, qty: 1, unitCostForeign: 10, unitCostBase: 10, totalForeign: 10, totalBase: 10 }] },
      },
    })
    try {
      await page.setViewportSize({ width: 1920, height: 1080 })
      await page.goto(`/purchase-orders/${po.id}`)
      const table = page.locator('table').filter({ has: page.getByRole('columnheader', { name: 'Net Received' }) })
      const barcodeHeader = table.getByRole('columnheader', { name: 'Barcode' })
      await expect(barcodeHeader).toBeVisible()

      // No sideways scroll on a wide screen, although the product name is long.
      expect(await table.evaluate((el) => el.parentElement!.scrollWidth - el.parentElement!.clientWidth)).toBe(0)
      // The attachments card keeps a readable width instead of spanning the screen.
      expect((await page.getByTestId('order-attachments-card').boundingBox())!.width).toBeLessThanOrEqual(1152)

      // A real pointer click: it fails if the sticky table header is painted over the picker.
      const picker = page.locator('details').filter({ has: page.locator('summary', { hasText: 'Columns' }) })
      await picker.locator('summary').click()
      await picker.getByLabel('Barcode').click({ timeout: 5000 })
      await expect(barcodeHeader).toHaveCount(0)

      // A saved choice survives a reload without a hydration mismatch.
      const pageErrors: string[] = []
      page.on('pageerror', (error) => pageErrors.push(error.message))
      await page.reload()
      await expect(table.getByRole('columnheader', { name: 'Supplier SKU' })).toBeVisible()
      await expect(barcodeHeader).toHaveCount(0)
      expect(pageErrors).toEqual([])

      // On a phone the order's actions wrap instead of running off the screen.
      await page.setViewportSize({ width: 390, height: 844 })
      const cancel = (await page.getByRole('button', { name: 'Cancel PO' }).boundingBox())!
      expect(cancel.x + cancel.width).toBeLessThanOrEqual(390)

      // The next step is a bar at the bottom of the screen, and the line's figures are on it, not off to the side.
      const primary = (await page.getByRole('button', { name: /confirm & send po/i }).boundingBox())!
      expect(primary.y + primary.height).toBeGreaterThan(844 - 40)
      for (const cell of [page.getByTestId('po-line-outstanding'), page.getByTestId('po-line-eta')]) {
        const box = (await cell.boundingBox())!
        expect(box.x + box.width).toBeLessThanOrEqual(390)
      }
    } finally {
      await db.purchaseOrderLine.deleteMany({ where: { poId: po.id } })
      await db.purchaseOrder.delete({ where: { id: po.id } })
      await db.product.delete({ where: { id: product.id } })
      await db.supplier.delete({ where: { id: supplier.id } })
      await db.$disconnect()
    }
  })

  test('closing a fully received purchase order does not call it closed short', async ({ page }) => {
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
    const stamp = Date.now()
    const supplier = await db.supplier.create({ data: { name: `E2E Close Supplier ${stamp}`, currency: 'GBP' } })
    const product = await db.product.create({ data: { sku: `E2E-CLOSE-${stamp}`, name: 'E2E close product' } })
    // PARTIALLY_RETURNED offers both Close PO and Cancel PO; every unit ordered was received.
    const po = await db.purchaseOrder.create({
      data: {
        reference: `PO-E2E-CLOSE-${stamp}`, supplierId: supplier.id, status: 'PARTIALLY_RETURNED', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 44, subtotalBase: 44, totalForeign: 44, totalBase: 44,
        lines: { create: [{ productId: product.id, qty: 44, qtyReceived: 44, qtyReturned: 1, unitCostForeign: 1, unitCostBase: 1, totalForeign: 44, totalBase: 44 }] },
      },
    })
    try {
      await page.goto(`/purchase-orders/${po.id}`)
      await expect(page.getByRole('button', { name: 'Cancel balance' })).toHaveCount(0)
      await page.getByRole('button', { name: 'Cancel PO' }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.getByRole('heading', { name: `Close this purchase order — ${po.reference}` })).toBeVisible()
      await expect(dialog.getByRole('button', { name: 'Close order' })).toBeVisible()
      await dialog.getByRole('button', { name: 'Keep order open' }).click()

      await page.getByRole('button', { name: 'Close PO' }).click()
      await dialog.getByRole('button', { name: 'Close order' }).click()

      await expect(page.getByText(`Closed ${po.reference} with all 44 unit(s) received.`)).toBeVisible()
      await expect(page.getByText(/closed short/i)).toHaveCount(0)
      const log = await db.activityLog.findFirstOrThrow({ where: { entityId: po.id }, orderBy: { createdAt: 'desc' } })
      expect(log.action).toBe('status_changed')
    } finally {
      await db.purchaseOrderLine.deleteMany({ where: { poId: po.id } })
      await db.purchaseOrder.delete({ where: { id: po.id } })
      await db.product.delete({ where: { id: product.id } })
      await db.supplier.delete({ where: { id: supplier.id } })
      await db.$disconnect()
    }
  })

  test('loads a help document detail page from the help index', async ({ page }) => {
    await page.goto('/help')
    await expect(page.getByRole('heading', { name: 'Documentation', exact: true })).toBeVisible()

    const docLink = page.getByRole('link', { name: 'Sales Orders', exact: true }).first()
    await docLink.click()

    await expect(page).toHaveURL(/\/help\/sales$/)
    await expect(page.getByRole('heading', { name: 'Sales Orders', level: 1, exact: true })).toBeVisible()
  })
})
