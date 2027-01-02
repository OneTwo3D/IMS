import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { addStockAdjustment, createDraftSalesOrder, createSimpleProduct } from './helpers'

const DEFAULT_WAREHOUSE_LABEL = 'DEFAULT — Default'
const DEFAULT_WAREHOUSE_CODE = 'DEFAULT'
const CBG_WAREHOUSE_LABEL = 'CBG — Cambridge'
const CBG_WAREHOUSE_CODE = 'CBG'

async function openMoreActions(page: Page) {
  await page.getByRole('button', { name: 'More actions', exact: true }).click()
}

async function createShippedSalesOrder(page: Page) {
  const product = await createSimpleProduct(page, { price: '21.00' })
  await addStockAdjustment(page, product.sku, 4, CBG_WAREHOUSE_CODE)
  await createDraftSalesOrder(page, { sku: product.sku, warehouseLabel: CBG_WAREHOUSE_LABEL })

  const orderId = page.url().split('/').pop()!
  await page.getByRole('button', { name: 'Process' }).click()
  await expect(page.getByText(/^Allocated$/)).toBeVisible()
  await expect
    .poll(async () => {
      await page.reload()
      return page.getByRole('button', { name: /create shipments/i }).isVisible()
    })
    .toBe(true)

  const createShipmentsButton = page.getByRole('button', { name: /create shipments/i })
  await expect(createShipmentsButton).toBeVisible()
  await createShipmentsButton.click()
  await expect(page.getByText(/shipment from/i)).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: /start picking/i }).click()
  await expect(page.getByText('Picking', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /mark packed/i }).click()
  await page.getByRole('button', { name: /^Ship$/ }).click()
  const shipDialog = page.getByRole('dialog', { name: /Ship/ })
  await shipDialog.getByRole('button', { name: /confirm shipment/i }).click()
  await expect(shipDialog).toBeHidden()
  await expect(page.getByText(/^Shipped$/).first()).toBeVisible()

  return { product, orderId }
}

test.describe('sales management workflows', () => {
  test.describe.configure({ mode: 'serial' })

  test('edits notes, clones, and deletes a draft sales order', async ({ page }) => {
    const product = await createSimpleProduct(page, { price: '14.50' })
    const original = await createDraftSalesOrder(page, { sku: product.sku, warehouseLabel: DEFAULT_WAREHOUSE_LABEL })
    const originalUrl = original.orderUrl

    await page.getByRole('button', { name: /notes/i }).click()
    const notesDialog = page.getByRole('dialog', { name: 'Edit Notes' })
    await notesDialog.locator('textarea').nth(0).fill('Handle with care')
    await notesDialog.locator('textarea').nth(1).fill('Internal pack note')
    await notesDialog.getByRole('button', { name: /save notes/i }).click()
    await expect(notesDialog).toBeHidden()
    await expect(page.getByText('Handle with care')).toBeVisible()
    await expect(page.getByText('Internal pack note')).toBeVisible()

    // Clone writes nothing by itself: it opens the New Order form filled in from this order.
    const originalId = new URL(originalUrl).pathname.split('/').pop()!
    await openMoreActions(page)
    await page.getByRole('menuitem', { name: /clone/i }).click()
    await page.waitForURL((url) => url.pathname === '/sales' && url.searchParams.get('cloneFrom') === originalId)
    const form = page.getByRole('dialog', { name: 'New Sales Order' })
    await expect(form.getByTestId('clone-notice')).toContainText('Nothing is created or reserved until you save')
    await expect(form.getByRole('combobox', { name: /^Customer/ })).toHaveValue(new RegExp(original.customerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    await expect(form.getByText(product.sku, { exact: true })).toBeVisible()
    const line = form.getByRole('row').filter({ hasText: product.sku })
    await expect(line.locator('input[type="number"]').nth(0)).toHaveValue('1')
    await expect(line.locator('input[type="number"]').nth(1)).toHaveValue('14.5')

    await form.getByRole('button', { name: /save as draft/i }).click()
    await page.waitForURL((url) => /^\/sales\/[^/]+$/.test(url.pathname) && url.pathname !== `/sales/${originalId}`)
    await expect(page.getByText(product.sku, { exact: true })).toBeVisible()
    // The old order's notes are not copied.
    await expect(page.getByText('Handle with care')).toHaveCount(0)
    await expect(page.getByText('Internal pack note')).toHaveCount(0)

    await page.once('dialog', (dialogEvent) => dialogEvent.accept())
    await page.getByRole('button', { name: /delete/i }).click()
    await page.waitForURL(/\/sales$/)
  })

  test('cancels a draft sales order', async ({ page }) => {
    const product = await createSimpleProduct(page, { price: '11.00' })
    await createDraftSalesOrder(page, { sku: product.sku, warehouseLabel: DEFAULT_WAREHOUSE_LABEL })

    await page.once('dialog', (dialogEvent) => dialogEvent.accept())
    await page.getByRole('button', { name: /^Cancel$/ }).click()
    await expect(page.getByText(/^Cancelled$/).first()).toBeVisible()
  })

  test('deallocates and reallocates stock on an allocated order', async ({ page }) => {
    const product = await createSimpleProduct(page, { price: '17.25' })
    await addStockAdjustment(page, product.sku, 3, DEFAULT_WAREHOUSE_CODE)
    await createDraftSalesOrder(page, { sku: product.sku, warehouseLabel: DEFAULT_WAREHOUSE_LABEL })

    await page.getByRole('button', { name: 'Process' }).click()
    await expect(page.getByText(/^Allocated$/).first()).toBeVisible()
    await expect(page.getByRole('heading', { name: /stock allocation/i })).toBeVisible()

    await page.once('dialog', (dialogEvent) => dialogEvent.accept())
    const deallocateButton = page.getByRole('button', { name: /^Deallocate$/ })
    await deallocateButton.click()
    await expect(deallocateButton).toBeHidden({ timeout: 15000 })
    await expect(page.getByRole('button', { name: /auto-allocate/i })).toBeVisible({ timeout: 15000 })

    await page.getByRole('button', { name: /auto-allocate/i }).click()
    await expect(page.getByRole('heading', { name: /stock allocation/i })).toBeVisible()
  })

  test('handles post-shipment documents and refund flows', async ({ page }) => {
    test.setTimeout(60_000)
    const { product, orderId } = await createShippedSalesOrder(page)
    const origin = new URL(page.url()).origin

    const documentPage = await page.context().newPage()
    const [orderPdf] = await Promise.all([
      documentPage.waitForEvent('download'),
      documentPage.evaluate((url) => { window.location.href = url }, `${origin}/api/sales-order/${orderId}`),
    ])
    await expect(orderPdf.suggestedFilename()).toMatch(/\.pdf$/i)
    const [packingSlip] = await Promise.all([
      documentPage.waitForEvent('download'),
      documentPage.evaluate((url) => { window.location.href = url }, `${origin}/api/packing-slip/${orderId}`),
    ])
    await expect(packingSlip.suggestedFilename()).toMatch(/\.pdf$/i)
    await documentPage.close()
    await page.reload()

    const generateInvoiceButton = page.getByRole('button', { name: /generate invoice/i })
    const pendingSyncBadge = page.getByText(/invoice pending sync/i)
    const invoiceOutcome = async () => {
      if (await generateInvoiceButton.isVisible().catch(() => false)) return 'generate'
      if (await pendingSyncBadge.isVisible().catch(() => false)) return 'pending-sync'
      return 'none'
    }
    const waitForInvoiceOutcome = async () => {
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        const outcome = await invoiceOutcome()
        if (outcome !== 'none') return outcome
        await page.waitForTimeout(250)
      }
      return 'none'
    }

    const invoiceState = await waitForInvoiceOutcome()

    if (invoiceState === 'generate') {
      await generateInvoiceButton.click()
      await expect(page.getByText(/Invoice #/i)).toBeVisible()

      const invoicePage = await page.context().newPage()
      const [invoicePdf] = await Promise.all([
        invoicePage.waitForEvent('download'),
        invoicePage.evaluate((url) => { window.location.href = url }, `${origin}/api/invoice/${orderId}`),
      ])
      await expect(invoicePdf.suggestedFilename()).toMatch(/\.pdf$/i)
      await invoicePage.close()

      await page.getByRole('button', { name: /add payment/i }).click()
      const paymentDialog = page.getByRole('dialog', { name: /Add Payment/ })
      await paymentDialog.locator('select').first().selectOption({ label: 'Bank Transfer' })
      await paymentDialog.locator('input').nth(2).fill(`PAY-${product.sku}`)
      await paymentDialog.getByRole('button', { name: /record payment/i }).click()
      await expect(paymentDialog).toBeHidden()
      await expect(page.getByText(/^Paid$/).first()).toBeVisible()
    } else if (invoiceState === 'pending-sync') {
      await expect(pendingSyncBadge).toBeVisible()
    } else {
      expect(process.env.E2E_XERO_ENABLED).not.toBe('true')
      await expect(generateInvoiceButton).toBeHidden()
      await expect(pendingSyncBadge).toBeHidden()
    }

    const refundButton = page.getByRole('button', { name: /^Refund$/ })
    const refundDialog = page.getByRole('dialog', { name: 'Process Refund' })
    await expect
      .poll(async () => {
        if (await refundDialog.isVisible().catch(() => false)) return true
        await refundButton.click()
        return refundDialog.isVisible().catch(() => false)
      }, { timeout: 15000 })
      .toBe(true)
    await expect(refundDialog.locator('input[type="number"]').first()).toBeVisible()
    await refundDialog.locator('input').first().fill('Customer return')
    await refundDialog.locator('input[type="number"]').first().fill('1')
    await refundDialog.getByRole('button', { name: /confirm refund/i }).click()
    await expect(refundDialog.getByRole('button', { name: /confirm refund/i })).toBeHidden({ timeout: 20000 })
    if (await refundDialog.isVisible().catch(() => false)) {
      await refundDialog.getByRole('button', { name: /^Close$/ }).click()
    }
    await expect(refundDialog).toBeHidden()

    await page.reload()
    await expect(page.getByText(/Refunds \(1\)/)).toBeVisible({ timeout: 15000 })
    await page.getByRole('button', { name: /Refunds \(1\)/ }).click()
    await expect(page.getByText('Customer return')).toBeVisible()
  })
})

// A confirmed order is edited from its own page: the form is loaded for it, not only for a draft.
test('opens Edit order on a processing sales order, changes the quantity and saves', async ({ page }) => {
  const product = await createSimpleProduct(page, { price: '12.00' })
  await addStockAdjustment(page, product.sku, 1, DEFAULT_WAREHOUSE_CODE)
  await createDraftSalesOrder(page, { sku: product.sku, warehouseLabel: DEFAULT_WAREHOUSE_LABEL })
  await page.getByRole('button', { name: 'Edit order' }).click()
  const draft = page.getByRole('dialog', { name: 'Edit Draft Order' })
  // Two ordered, one in stock: the order stays Processing when it is processed.
  await draft.locator('tbody tr').first().locator('input[type="number"]').first().fill('2')
  await draft.getByRole('button', { name: 'Save changes' }).click()
  await expect(draft).toHaveCount(0)
  await page.getByRole('button', { name: 'Process' }).click()
  await expect(page.getByText(/^Processing$/).first()).toBeVisible()

  await page.getByRole('button', { name: 'Edit order' }).click()
  const edit = page.getByRole('dialog', { name: 'Edit Order', exact: true })
  const qty = edit.locator('tbody tr').first().locator('input[type="number"]').first()
  await expect(qty).toHaveValue('2')
  await qty.fill('3')
  // Units that cannot be reserved are reported after the save.
  page.on('dialog', (shown) => { void shown.accept() })
  await edit.getByRole('button', { name: 'Save changes' }).click()
  await expect(edit).toHaveCount(0)

  await page.reload()
  await page.getByRole('button', { name: 'Edit order' }).click()
  await expect(page.getByRole('dialog', { name: 'Edit Order', exact: true }).locator('tbody tr').first().locator('input[type="number"]').first()).toHaveValue('3')
})
