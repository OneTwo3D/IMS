import { expect, test, type Page } from '@playwright/test'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../app/generated/prisma/client'

// The Returns (RMA) section: open a case from an order, approve it where the route has to be chosen, find it in the list,
// and the same pages at phone width. RMA_SHOTS_DIR, when set, saves a picture of each page.
const shot = async (page: Page, name: string) => {
  if (!process.env.RMA_SHOTS_DIR) return
  // The shell scrolls inside <main>, so the window is made tall for the picture and put back.
  const size = page.viewportSize()!
  await page.setViewportSize({ width: size.width, height: 1800 })
  await page.screenshot({ path: `${process.env.RMA_SHOTS_DIR}/${name}.png` })
  await page.setViewportSize(size)
}
const noSidewaysScroll = async (page: Page) => {
  expect(await page.evaluate(() => {
    const main = document.querySelector('#main-content')!
    return Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - window.innerWidth)
  })).toBeLessThanOrEqual(0)
}

test('a case is opened from the order, approved with a route question and found in the list', async ({ page }) => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
  const stamp = `${Date.now()}`.slice(-8)
  const setSwitch = (value: string) => db.setting.upsert({ where: { key: 'return_cases_enabled' }, create: { key: 'return_cases_enabled', value }, update: { value } })
  const rate = await db.taxRate.create({ data: { name: `E2E RMA zero ${stamp}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' } })
  try {
    await setSwitch('true')
    const warehouse = await db.warehouse.findUniqueOrThrow({ where: { code: 'CBG' } })
    const product = await db.product.create({ data: { sku: `E2E-RMA-${stamp}`, name: 'Example extruder kit' } })
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `E2E-RMA-${stamp}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: 1, paidAt: new Date(), shipFromWarehouseId: warehouse.id,
        customerName: 'Ada Example', customerEmail: 'ada@example.invalid',
        subtotalForeign: 30, totalForeign: 30, subtotalBase: 30, taxBase: 0, totalBase: 30,
        lines: { create: [{ productId: product.id, sku: product.sku, description: product.name, qty: 3, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 0, taxBase: 0, totalForeign: 30, totalBase: 30, taxRateId: rate.id }] },
      },
      include: { lines: true },
    })
    await db.shipment.create({
      data: { orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(), lines: { create: [{ lineId: order.lines[0]!.id, productId: product.id, qty: 1 }] } },
    })

    await page.goto(`/sales/${order.id}`)
    await page.getByRole('link', { name: 'Open return or refund' }).click()
    await expect(page.getByRole('heading', { name: 'New return case' })).toBeVisible()
    await page.getByLabel(`Quantity: ${product.name}`).fill('2')
    await shot(page, 'new-case')
    await page.getByRole('button', { name: 'Open case' }).click()

    await expect(page.getByText('Next step: Approve or reject (support)')).toBeVisible()
    const number = (await page.getByRole('heading', { level: 1, name: /^RMA/ }).textContent())!
    const route = page.getByLabel(`What happens: ${product.name}`)
    await expect(route).toBeVisible()
    await page.getByRole('button', { name: 'Approve', exact: true }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'say whether' })).toBeVisible()
    await route.selectOption('CANCEL')
    await expect(page.getByRole('alert').filter({ hasText: 'say whether' })).toHaveCount(0)
    await shot(page, 'case-page')
    await page.getByRole('button', { name: 'Approve', exact: true }).click()
    await expect(page.getByText('Next step: Stop these items before they ship (warehouse)')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0)

    await page.goto('/sales/returns')
    await expect(page.getByRole('link', { name: number })).toBeVisible()
    await page.getByRole('navigation', { name: 'Stages' }).getByRole('link', { name: /^Stopping/ }).click()
    await expect(page).toHaveURL(/stage=STOPPING/)
    await expect(page.getByRole('link', { name: number })).toBeVisible()
    await page.getByRole('searchbox').fill('nobody at all')
    await expect(page.getByText('No return cases match.')).toBeVisible()
    await page.getByRole('searchbox').fill(product.sku!)
    await expect(page.getByRole('link', { name: number })).toBeVisible()
    await shot(page, 'list')

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/sales/returns')
    await expect(page.getByRole('link', { name: number })).toBeVisible()
    await noSidewaysScroll(page)
    await shot(page, 'list-phone')
    await page.getByRole('link', { name: number }).click()
    await expect(page.getByRole('heading', { level: 1, name: number })).toBeVisible()
    await noSidewaysScroll(page)
    await shot(page, 'case-page-phone')
    await page.goto(`/sales/returns/new?order=${order.id}`)
    await expect(page.getByRole('button', { name: 'Open case' })).toBeVisible()
    await noSidewaysScroll(page)
  } finally {
    // The order and its case stay in the e2e database, as other specs leave theirs.
    await setSwitch('false')
    await db.taxRate.update({ where: { id: rate.id }, data: { active: false } })
    await db.$disconnect()
  }
})
