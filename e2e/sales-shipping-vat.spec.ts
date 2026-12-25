import { PrismaPg } from '@prisma/adapter-pg'
import { expect, test } from '@playwright/test'
import { PrismaClient } from '../app/generated/prisma/client'
import { createSimpleProduct, uniqueSuffix } from './helpers'

/** The sales order form says which VAT rate shipping gets before saving, from the same rule the server applies. Makes its own two rates, for no country a real order has. */
test('shipping on a manual order with no VAT Rate chosen takes the products\' rate, and mixed rates are refused', async ({ page }) => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
  const stamp = uniqueSuffix()
  const standard = await db.taxRate.create({ data: { name: `E2E standard ${stamp}`, rate: 0.2, countryCode: 'zz' } })
  const reduced = await db.taxRate.create({ data: { name: `E2E reduced ${stamp}`, rate: 0.05, countryCode: 'zz' } })
  try {
    const first = await createSimpleProduct(page, { price: '10.00' })
    const second = await createSimpleProduct(page, { price: '10.00' })

    await page.goto('/sales')
    const newOrderButton = page.getByRole('button', { name: /new order/i })
    const dialog = page.getByRole('dialog', { name: 'New Sales Order' })
    await newOrderButton.click()
    if (!(await dialog.isVisible())) await newOrderButton.click()
    await dialog.getByRole('heading', { name: 'New Sales Order' }).waitFor()

    await dialog.locator('select').first().selectOption({ index: 1 })
    await dialog.getByLabel('Incl. VAT').uncheck()
    const addProduct = async (sku: string) => {
      await dialog.getByPlaceholder(/search product to add/i).fill(sku)
      await dialog.getByRole('button', { name: new RegExp(sku) }).first().click()
    }
    await addProduct(first.sku)
    await dialog.locator('tbody tr').first().locator('input[type="number"]').nth(1).fill('10')
    const lineRate = (row: number) => dialog.locator('tbody tr').nth(row).locator('select')
    await lineRate(0).selectOption(standard.id)
    await dialog.locator('div').filter({ hasText: /^Shipping/ }).locator('input[type="number"]').fill('5')

    await expect(dialog.getByTestId('shipping-vat-rate')).toHaveText(`VAT on shipping: ${standard.name} (20%), from the products.`)
    const total = dialog.locator('div.border-t.font-medium').filter({ hasText: /^Total/ })
    await expect(total).toContainText('18.00')

    // A second line on another rate: the form says why saving will be refused, and it is.
    await addProduct(second.sku)
    await lineRate(1).selectOption(reduced.id)
    await expect(dialog.getByTestId('shipping-vat-refusal')).toContainText('the goods are on different VAT rates')
    await dialog.getByRole('button', { name: /save as draft/i }).click()
    await expect(dialog).toBeVisible()
    await dialog.locator('tbody tr').nth(1).getByRole('button').click()
    await expect(dialog.getByTestId('shipping-vat-refusal')).toHaveCount(0)

    await dialog.getByRole('button', { name: /save as draft/i }).click()
    await page.waitForURL(/\/sales\/.+/)
    await expect(page.getByText('18.00').first()).toBeVisible()

    // Reopened, the stored rate is selected. Another rate is noted, not blocked; "From the products" takes it from the products again.
    await page.getByRole('button', { name: 'Edit order' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit Draft Order' })
    const vatRate = edit.locator('select').filter({ has: page.locator('option', { hasText: 'From the products' }) })
    await expect(vatRate).toHaveValue(standard.id)
    await expect(edit.getByTestId('shipping-vat-rate')).toContainText('the chosen VAT Rate')
    await expect(edit.getByTestId('shipping-vat-differs')).toHaveCount(0)
    await edit.locator('tbody tr').first().locator('select').selectOption(reduced.id)
    await expect(edit.getByTestId('shipping-vat-differs')).toHaveText(`Shipping uses ${standard.name} (20%), the products use ${reduced.name} (5%).`)
    await vatRate.selectOption('')
    await expect(edit.getByTestId('shipping-vat-rate')).toHaveText(`VAT on shipping: ${reduced.name} (5%), from the products.`)

    // The stored rate is no longer available and the products give another percentage: the form says so on opening, and "From the products" can be picked (which is then not warned about after saving).
    await page.reload()
    const orderId = page.url().split('/sales/')[1]!.split(/[?#]/)[0]!
    await db.salesOrder.update({ where: { id: orderId }, data: { taxRateName: `E2E gone ${stamp}`, taxRatePercent: 0.05 } })
    await page.reload()
    const alerts: string[] = []
    page.on('dialog', (shown) => { alerts.push(shown.message()); void shown.accept() })
    await page.getByRole('button', { name: 'Edit order' }).click()
    const reopened = page.getByRole('dialog', { name: 'Edit Draft Order' })
    const gone = reopened.locator('select').filter({ has: page.locator('option', { hasText: 'From the products' }) })
    await expect(gone.locator('option:checked')).toHaveText(`E2E gone ${stamp} (no longer available)`)
    await expect(reopened.getByTestId('shipping-vat-gone')).toContainText('Saving taxes shipping at 20% instead of 5%')
    await gone.selectOption('')
    await expect(reopened.getByTestId('shipping-vat-gone')).toHaveCount(0)
    await reopened.getByRole('button', { name: 'Save changes' }).click()
    await expect(reopened).toHaveCount(0)
    await expect.poll(async () => (await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).taxRateName).toBe(standard.name)
    expect(alerts).toEqual([])
  } finally {
    await db.taxRate.updateMany({ where: { id: { in: [standard.id, reduced.id] } }, data: { active: false } })
    await db.$disconnect()
  }
})
