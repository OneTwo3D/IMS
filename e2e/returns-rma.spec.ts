import { randomUUID } from 'node:crypto'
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

/** With a warehouse system connected, a person has to confirm that units will not be sent. Returns how to take it away again. */
const connectWarehouseSystem = async (db: PrismaClient, stamp: string) => {
  if ((await db.wmsConnection.count({ where: { active: true } })) > 0) return async () => {}
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `e2e-rma-${stamp}` } })
  return async () => { await db.wmsConnection.delete({ where: { id: connection.id } }) }
}

const openFromOrder = async (page: Page, orderId: string, productName: string) => {
  await page.goto(`/sales/${orderId}`)
  await page.getByRole('link', { name: 'Open return or refund' }).click()
  await page.getByLabel(`Quantity: ${productName}`).fill('1')
  await page.getByRole('button', { name: 'Open case' }).click()
  await expect(page.getByText('Next step: Approve or reject (support)')).toBeVisible()
  return (await page.getByRole('heading', { level: 1, name: /^RMA/ }).textContent())!
}

test('cases are opened, decided, noted, withdrawn and found from the list, order, customer and dashboard', async ({ page, context }) => {
  // One long walk through the section; on a cold dev server every page compiles first.
  test.setTimeout(180_000)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
  const stamp = `${Date.now()}`.slice(-8)
  const setSwitch = (value: string) => db.setting.upsert({ where: { key: 'return_cases_enabled' }, create: { key: 'return_cases_enabled', value }, update: { value } })
  const rate = await db.taxRate.create({ data: { name: `E2E RMA zero ${stamp}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' } })
  const disconnect = await connectWarehouseSystem(db, stamp)
  try {
    await setSwitch('true')
    const warehouse = await db.warehouse.findUniqueOrThrow({ where: { code: 'CBG' } })
    const product = await db.product.create({ data: { sku: `E2E-RMA-${stamp}`, name: 'Example extruder kit' } })
    const customer = await db.customer.create({ data: { firstName: 'Ada', lastName: 'Example', email: `ada-${stamp}@example.invalid` } })
    const order = await db.salesOrder.create({
      data: {
        customerId: customer.id,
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
    // The default columns fit the window: nothing is cut off behind a sideways scroll.
    expect(await page.locator('table').evaluate((table) => table.parentElement!.scrollWidth - table.parentElement!.clientWidth)).toBeLessThanOrEqual(0)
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
    await page.setViewportSize({ width: 1280, height: 720 })

    // A second case on the unit that was sent: staff note, amounts, dashboard, then rejected.
    const second = await openFromOrder(page, order.id, product.name)
    await page.getByRole('textbox', { name: 'Staff notes' }).fill('Phoned on Monday')
    await page.getByRole('button', { name: 'Save note' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Note saved.' })).toBeVisible()
    await page.getByRole('button', { name: 'Change amounts without an item' }).click()
    await page.getByRole('button', { name: 'Add an amount' }).click()
    await page.getByLabel('Amount 1: GBP without VAT').fill('3.50')
    await page.getByRole('button', { name: 'Save amounts' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Amounts saved.' })).toBeVisible()
    await expect(page.getByText('£13.50')).toBeVisible()
    await page.reload()
    await expect(page.getByText('Shipping - £3.50 without VAT')).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Staff notes' })).toHaveValue('Phoned on Monday')

    await page.goto('/dashboard')
    const line = page.getByRole('link', { name: /Returns: \d+ to decide, \d+ to pay, \d+ late/ })
    await expect(line).toContainText('1 to decide')
    await line.click()
    await page.getByRole('link', { name: second }).click()
    await page.getByLabel('Why it is rejected').fill('Outside the return period')
    await page.getByRole('button', { name: 'Reject', exact: true }).click()
    await expect(page.getByText('Closed: nothing is to be paid for this case')).toBeVisible()
    await expect(page.getByText('Total of this case, with VAT')).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Staff notes' })).toHaveValue(/Phoned on Monday[\s\S]*Rejected: Outside the return period/)
    await expect(page.getByRole('button', { name: 'Reject', exact: true })).toHaveCount(0)

    // A third: approved to come back, instructions in another language and copied, then withdrawn by the customer.
    const third = await openFromOrder(page, order.id, product.name)
    await page.getByRole('button', { name: 'Approve', exact: true }).click()
    await expect(page.getByText('Next step: Wait for the goods to arrive (warehouse)')).toBeVisible()
    const customerText = page.getByRole('button', { name: 'Copy return instructions in English' }).locator('xpath=ancestor::*[@data-slot="card-content"][1]')
    const english = await customerText.innerText()
    await page.getByLabel('Language').selectOption('de')
    await expect.poll(() => customerText.innerText()).not.toBe(english)
    await page.getByRole('button', { name: 'Copy return instructions in German' }).click()
    await expect(page.getByText('Copied (DE).')).toBeVisible()
    const copied = await page.evaluate(() => navigator.clipboard.readText())
    expect(copied.length).toBeGreaterThan(10)
    await expect(customerText).toContainText(copied)

    await page.getByRole('button', { name: 'Customer withdrew the request' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Record withdrawal' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText('Closed: Withdrawn by customer').first()).toBeVisible()
    await expect(page.getByText('Closed: nothing is to be paid for this case')).toBeVisible()

    await page.goto(`/sales/contacts/${customer.id}`)
    for (const listed of [number, second, third]) await expect(page.getByRole('link', { name: listed, exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Open return or refund' })).toHaveCount(0)

    await page.goto('/sales/returns?tab=closed')
    const closedRow = page.getByRole('row').filter({ hasText: third })
    await expect(closedRow).toContainText('Closed: Withdrawn by customer')
    await expect(closedRow).not.toContainText('£')
  } finally {
    // The order and its case stay in the e2e database, as other specs leave theirs.
    await setSwitch('false')
    await disconnect()
    await db.taxRate.update({ where: { id: rate.id }, data: { active: false } })
    await db.$disconnect()
  }
})

test('returned goods are booked in, part to a warehouse and the rest to scrap, taken back, and recorded as never arrived', async ({ page }) => {
  test.setTimeout(180_000)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
  const stamp = `${Date.now()}`.slice(-8)
  const setSwitch = (value: string) => db.setting.upsert({ where: { key: 'return_cases_enabled' }, create: { key: 'return_cases_enabled', value }, update: { value } })
  try {
    await setSwitch('true')
    const warehouse = await db.warehouse.findUniqueOrThrow({ where: { code: 'CBG' } })
    const product = await db.product.create({ data: { sku: `E2E-RMB-${stamp}`, name: 'Example nozzle pack' } })
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `E2E-RMB-${stamp}`, status: 'COMPLETED', currency: 'GBP', fxRateToBase: 1, paidAt: new Date(), shipFromWarehouseId: warehouse.id,
        customerName: 'Ada Example', subtotalForeign: 30, totalForeign: 30, subtotalBase: 30, taxBase: 0, totalBase: 30,
        lines: { create: [{ productId: product.id, sku: product.sku, description: product.name, qty: 3, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 0, taxBase: 0, totalForeign: 30, totalBase: 30 }] },
      },
      include: { lines: true },
    })
    const layer = await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: 3, remainingQty: 0, unitCostBase: 4 } })
    await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(),
        lines: { create: [{ lineId: order.lines[0]!.id, productId: product.id, qty: 3, costLayerSnapshot: [{ costLayerId: layer.id, qty: '3', unitCostBase: '4' }] }] },
      },
    })
    const onHand = async () => Number((await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId: product.id, warehouseId: warehouse.id } } }))?.quantity ?? 0)

    await page.goto(`/sales/${order.id}`)
    await page.getByRole('link', { name: 'Open return or refund' }).click()
    await page.getByLabel(`Quantity: ${product.name}`).fill('3')
    await page.getByRole('button', { name: 'Open case' }).click()
    await page.getByRole('button', { name: 'Approve', exact: true }).click()
    await expect(page.getByText('Next step: Wait for the goods to arrive (warehouse)')).toBeVisible()

    const goods = page.getByTestId(`goods-${product.sku}`)
    const quantity = page.getByLabel(`Quantity arrived: ${product.name}`)
    const where = page.getByLabel(`Where they go: ${product.name}`)
    await expect(page.getByText('Booking goods in does not refund the customer. The refund is a separate step.')).toBeVisible()
    await quantity.fill('1')
    await where.selectOption(warehouse.id)
    await goods.getByRole('button', { name: 'Book in' }).dblclick()
    await expect(goods).toContainText('2 still expected.')
    expect(await onHand()).toBe(1)

    await quantity.fill('1')
    await where.selectOption('SCRAP')
    await goods.getByRole('button', { name: 'Book in' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Record as scrap' }).click()
    await expect(goods).toContainText('1 still expected.')
    expect(await onHand()).toBe(1)
    await shot(page, 'case-goods')

    await page.getByRole('button', { name: new RegExp(`^Undo 1 x ${product.sku} to (?!scrap)`) }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Take back' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(goods).toContainText('2 still expected.')
    await expect(page.getByText('taken back', { exact: false }).first()).toBeVisible()
    expect(await onHand()).toBe(0)

    await page.setViewportSize({ width: 390, height: 844 })
    await noSidewaysScroll(page)
    await shot(page, 'case-goods-phone')
    await page.getByText('Some will never arrive').click()
    await page.getByLabel(/^Why they will not arrive/).fill('Lost by the carrier')
    await page.getByRole('button', { name: 'Record as never arrived' }).click()
    await expect(page.getByText('2 recorded as never arrived: Lost by the carrier. If they turn up after all, book them in here.')).toBeVisible()
    await noSidewaysScroll(page)

    // They turn up after all: within the approval, so no question about booking more than was approved.
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(goods).toContainText('0 still expected.')
    await quantity.fill('1')
    await where.selectOption(warehouse.id)
    // No unit cost field here, so the button follows the destination list with no empty column between them.
    const list = (await where.boundingBox())!
    const button = (await goods.getByRole('button', { name: 'Book in' }).boundingBox())!
    expect(button.x - (list.x + list.width)).toBeLessThan(40)
    await goods.getByRole('button', { name: 'Book in' }).click()
    await expect(page.getByText('Goods arrived that had been recorded as never arriving.', { exact: false })).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(await onHand()).toBe(1)
  } finally {
    await setSwitch('false')
    await db.$disconnect()
  }
})

/** A picture at desktop width and one at 360 px, where nothing may scroll sideways. */
const bothWidths = async (page: Page, name: string) => {
  await shot(page, name)
  await page.setViewportSize({ width: 360, height: 740 })
  await noSidewaysScroll(page)
  await shot(page, `${name}-360`)
  await page.setViewportSize({ width: 1280, height: 720 })
}

test('a refund is stopped for, requested, survives a lost answer, is paid, paid with another amount and withdrawn', async ({ page }) => {
  test.setTimeout(240_000)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
  const stamp = `${Date.now()}`.slice(-8)
  const setSwitch = (value: string) => db.setting.upsert({ where: { key: 'return_cases_enabled' }, create: { key: 'return_cases_enabled', value }, update: { value } })
  const rate = await db.taxRate.create({ data: { name: `E2E RMA 20 ${stamp}`, rate: 0.2, usedFor: 'SALES', accountingTaxType: `E2ERMA${stamp}` } })
  const disconnect = await connectWarehouseSystem(db, stamp)
  try {
    await setSwitch('true')
    const warehouse = await db.warehouse.findUniqueOrThrow({ where: { code: 'CBG' } })
    const product = await db.product.create({ data: { sku: `E2E-RMC-${stamp}`, name: 'Example hotend' } })
    const orderOfThree = () => db.salesOrder.create({
      data: {
        orderNumber: `E2E-RMC-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: 1, paidAt: new Date(), shipFromWarehouseId: warehouse.id,
        customerName: 'Ada Example', subtotalForeign: 30, taxForeign: 6, totalForeign: 36, subtotalBase: 30, taxBase: 6, totalBase: 36, taxRatePercent: 0.2,
        lines: { create: [{ productId: product.id, sku: product.sku, description: product.name, qty: 3, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 6, taxBase: 6, totalForeign: 30, totalBase: 30, taxRateId: rate.id }] },
      },
      include: { lines: true },
    })
    const approve = async (orderId: string, units: string) => {
      await page.goto(`/sales/${orderId}`)
      await page.getByRole('link', { name: 'Open return or refund' }).click()
      await page.getByLabel(`Quantity: ${product.name}`).fill(units)
      await page.getByRole('button', { name: 'Open case' }).click()
      await expect(page.getByText('Next step: Approve or reject (support)')).toBeVisible()
      await page.getByRole('button', { name: 'Approve', exact: true }).click()
    }
    const stop = async (units: string) => {
      await page.getByLabel(`Units that will not be sent: ${product.name}`).fill(units)
      await page.getByRole('button', { name: 'Confirm stopped' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Confirm stopped' }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
    }
    const amount = page.getByLabel(`Amount without VAT: Items not sent ${product.name}`)
    const request = page.getByRole('button', { name: 'Request this refund' })
    const total = page.getByTestId('refund-total')
    const toPay = page.getByRole('region', { name: 'Refund to pay' })
    const refunds = (orderId: string) => db.salesOrderRefund.findMany({ where: { orderId, deletedAt: null } })

    // Approve, confirm the stop in two parts, request with a lost answer, pay with the keyboard, closed.
    const first = await orderOfThree()
    await page.goto(`/sales/${first.id}`)
    await page.getByRole('link', { name: 'Open return or refund' }).click()
    await page.getByLabel(`Quantity: ${product.name}`).fill('1')
    await page.getByRole('button', { name: 'Open case' }).click()
    await expect(page.getByText('Next step: Approve or reject (support)')).toBeVisible()
    await bothWidths(page, 'stage-to-decide')
    await approve(first.id, '2')
    await expect(page.getByText('Next step: Stop these items before they ship (warehouse)')).toBeVisible()
    await bothWidths(page, 'stage-stopping')
    await stop('1')
    await expect(page.getByText('1 of 2 still to be stopped', { exact: false })).toBeVisible()
    await stop('1')
    await expect(page.getByText('Next step: Refund the customer (accounts)')).toBeVisible()
    await bothWidths(page, 'stage-refund-to-request')

    await page.getByRole('button', { name: 'Request refund' }).click()
    await expect(total).toContainText('£20.00')
    await amount.fill('99')
    await expect(page.getByRole('alert').filter({ hasText: 'left to refund' })).toBeVisible()
    await expect(request).toBeDisabled()
    await amount.fill('15')
    await expect(total).toContainText('£15.00')
    await expect(total).toContainText('£18.00')
    await expect(request).toBeEnabled()
    await bothWidths(page, 'request-form')
    // The server gets the request and its answer never arrives.
    await page.route('**/sales/returns/**', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fetch()
      await route.abort()
    })
    await request.click()
    await expect(page.getByRole('alert').filter({ hasText: 'IMS cannot tell whether this was saved' })).toBeVisible()
    await expect(amount).toHaveValue('15')
    await page.unroute('**/sales/returns/**')
    await request.click()
    await expect(toPay).toContainText('To pay, with VAT: £18.00')
    expect(await refunds(first.id)).toHaveLength(1)
    await expect(page.getByText('Next step: Pay the requested refund (accounts)')).toBeVisible()
    await bothWidths(page, 'stage-to-pay')

    await toPay.getByLabel('Payment reference').fill('BANK-1')
    await toPay.getByLabel('Payment reference').press('Enter')
    await expect(page.getByText('Closed: Refunded').first()).toBeVisible()
    await expect(page.getByText('Refunded, with VAT')).toBeVisible()
    await expect(page.getByText('reference BANK-1', { exact: false })).toBeVisible()
    await expect(toPay).toHaveCount(0)
    await bothWidths(page, 'stage-closed')
    expect((await refunds(first.id))[0]!.paymentState).toBe('SETTLED')

    // Request and withdraw: the units are owed again.
    const second = await orderOfThree()
    await approve(second.id, '1')
    await stop('1')
    await page.getByRole('button', { name: 'Request refund' }).click()
    await expect(total).toContainText('£10.00')
    await request.dblclick()
    await expect(toPay).toContainText('To pay, with VAT: £12.00')
    expect(await refunds(second.id)).toHaveLength(1)
    await toPay.getByRole('button', { name: 'Withdraw the request' }).click()
    await bothWidths(page, 'withdraw-dialog')
    await page.getByRole('dialog').getByRole('button', { name: 'Withdraw' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(toPay).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Request refund' })).toBeVisible()
    expect(await refunds(second.id)).toHaveLength(0)

    // Goodwill left out is not refunded, and a stop confirmed from a page that is out of date is refused.
    const nozzle = await db.product.create({ data: { sku: `E2E-RMN-${stamp}`, name: 'Example nozzle' } })
    const fourth = await orderOfThree()
    await db.salesOrderLine.create({ data: { orderId: fourth.id, productId: nozzle.id, sku: nozzle.sku, description: nozzle.name, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 2, taxBase: 2, totalForeign: 10, totalBase: 10, taxRateId: rate.id } })
    await db.salesOrder.update({ where: { id: fourth.id }, data: { subtotalForeign: 40, subtotalBase: 40, taxForeign: 8, taxBase: 8, totalForeign: 48, totalBase: 48 } })
    await approve(fourth.id, '2')
    await page.getByRole('button', { name: 'Change amounts without an item' }).click()
    await page.getByRole('button', { name: 'Add an amount' }).click()
    await page.getByLabel('Amount 1: what for').selectOption('GOODWILL')
    await page.getByLabel('Amount 1: GBP without VAT').fill('5')
    await page.getByRole('button', { name: 'Save amounts' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Amounts saved.' })).toBeVisible()
    await expect(page.getByText('A refund can be requested once the units are confirmed as stopped.', { exact: false })).toHaveCount(0)

    // Someone else confirms one of the two after this page was loaded.
    const caseId = page.url().split('/').pop()!
    await db.returnCaseLine.updateMany({ where: { caseId }, data: { stoppedQty: 1 } })
    await page.getByRole('button', { name: 'Confirm stopped' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm stopped' }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'eload the page' })).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText('1 of 2 still to be stopped', { exact: false })).toBeVisible()
    expect(Number((await db.returnCaseLine.findFirstOrThrow({ where: { caseId } })).stoppedQty)).toBe(1)
    await bothWidths(page, 'stop-changed')
    await stop('1')

    await page.getByRole('button', { name: 'Request refund' }).click()
    await expect(total).toContainText('£25.00')
    await expect(total).toContainText('£30.00')
    await bothWidths(page, 'request-form-goodwill')
    // Typing on through 0 and "0." keeps the goodwill row, its focus and what was typed.
    const goodwill = page.getByLabel(/^Amount without VAT: Goodwill/).first()
    // Two order lines share it, so there are two rows: the first one is edited, then set back.
    const share = await goodwill.inputValue()
    for (const typed of ['0', '0.', '0.5', share]) {
      const sum = `£${(25 - Number(share) + Number(typed)).toFixed(2)}`
      await goodwill.fill(typed)
      await expect(total).toContainText(sum)
      await expect(goodwill).toHaveValue(typed)
      await expect(goodwill).toBeFocused()
    }
    await page.getByRole('button', { name: 'Leave out all goodwill' }).click()
    await expect(total).toContainText('£20.00')
    await expect(total).toContainText('£24.00')
    await expect(page.getByText('Left out: Goodwill')).toBeVisible()
    await bothWidths(page, 'request-form-goodwill-left-out')
    await request.click()
    await expect(toPay).toContainText('To pay, with VAT: £24.00')
    expect((await refunds(fourth.id)).map((refund) => Number(refund.totalForeign))).toEqual([20])

    // Goods not back yet: paid before they arrive, with a reason, and with another amount than asked.
    const third = await orderOfThree()
    await db.shipment.create({
      data: { orderId: third.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(), lines: { create: [{ lineId: third.lines[0]!.id, productId: product.id, qty: 3 }] } },
    })
    await db.salesOrder.update({ where: { id: third.id }, data: { status: 'COMPLETED' } })
    await approve(third.id, '2')
    await expect(page.getByText('Next step: Wait for the goods to arrive (warehouse)')).toBeVisible()
    await bothWidths(page, 'stage-waiting-goods')
    await page.getByRole('button', { name: 'Request refund' }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'not booked in' })).toBeVisible()
    await page.getByLabel('Pay before the goods arrive').check()
    await expect(total).toContainText('£20.00')
    await page.getByLabel('Why the money goes back before the goods').fill('Waiting too long')
    await request.click()
    await expect(toPay).toContainText('To pay, with VAT: £24.00')
    await toPay.getByLabel('Payment reference').fill('BANK-2')
    await toPay.getByLabel('Amount paid with VAT, only if different').fill('18.00')
    await toPay.getByRole('button', { name: 'Mark as paid' }).click()
    await expect(page.getByText('reference BANK-2', { exact: false })).toContainText('£18.00')
    await expect(page.getByText('Next step: Wait for the goods to arrive (warehouse)')).toBeVisible()
    await bothWidths(page, 'stage-paid-goods-awaited')

    await page.goto(`/sales/${third.id}`)
    await expect(page.getByRole('link', { name: /^RMA/ })).toBeVisible()
  } finally {
    await setSwitch('false')
    await disconnect()
    await db.taxRate.update({ where: { id: rate.id }, data: { active: false } })
    await db.$disconnect()
  }
})

// The shop cannot be played here, so the refund it "made" is written the way the import parks it: the case page asks, and is answered.
test('a WooCommerce refund of another amount is asked about on the case, and answered', async ({ page }) => {
  test.setTimeout(180_000)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
  const stamp = `9${`${Date.now()}`.slice(-7)}` // also the WooCommerce refund id below, which is a number and so never starts with 0
  const setSwitch = (value: string) => db.setting.upsert({ where: { key: 'return_cases_enabled' }, create: { key: 'return_cases_enabled', value }, update: { value } })
  const rate = await db.taxRate.create({ data: { name: `E2E RMS 20 ${stamp}`, rate: 0.2, usedFor: 'SALES', accountingTaxType: `E2ERMS${stamp}` } })
  const disconnect = await connectWarehouseSystem(db, stamp)
  try {
    await setSwitch('true')
    const warehouse = await db.warehouse.findUniqueOrThrow({ where: { code: 'CBG' } })
    const product = await db.product.create({ data: { sku: `E2E-RMS-${stamp}`, name: 'Example nozzle' } })
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `E2E-RMS-${stamp}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: 1, paidAt: new Date(), shipFromWarehouseId: warehouse.id,
        customerName: 'Ada Example', subtotalForeign: 60, taxForeign: 12, totalForeign: 72, subtotalBase: 60, taxBase: 12, totalBase: 72, taxRatePercent: 0.2,
        lines: { create: [{ productId: product.id, sku: product.sku, description: product.name, qty: 6, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 12, taxBase: 12, totalForeign: 60, totalBase: 60, taxRateId: rate.id }] },
        shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: stamp } },
      },
    })
    await page.goto(`/sales/${order.id}`)
    await page.getByRole('link', { name: 'Open return or refund' }).click()
    await page.getByLabel(`Quantity: ${product.name}`).fill('4')
    await page.getByRole('button', { name: 'Open case' }).click()
    await page.getByRole('button', { name: 'Approve', exact: true }).click()
    await page.getByLabel(`Units that will not be sent: ${product.name}`).fill('4')
    await page.getByRole('button', { name: 'Confirm stopped' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm stopped' }).click()
    await page.getByRole('button', { name: 'Request refund' }).click()
    await expect(page.getByTestId('refund-total')).toContainText('£40.00')
    await page.getByRole('button', { name: 'Request this refund' }).click()
    const toPay = page.getByRole('region', { name: 'Refund to pay' })
    await expect(toPay).toContainText('To pay, with VAT: £48.00')
    await expect(toPay.getByRole('radio', { name: 'Refunded in WooCommerce' })).toBeVisible()
    await bothWidths(page, 'shop-mark-as-paid')

    const at = new Date().toISOString().slice(0, 19)
    await db.shoppingSyncLog.create({
      data: {
        connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: 'SalesOrder', entityId: order.id, externalId: stamp, recordKind: 'WC_REFUND_PARK',
        errorMessage: `WooCommerce refund ${stamp} was NOT recorded and nothing was linked. Answer it on the return case page.`,
        payload: { id: Number(stamp), amount: '45.00', date_created: at, date_created_gmt: at, reason: '', refunded_payment: true, meta_data: [], line_items: [], shipping_lines: [], fee_lines: [] },
      },
    })
    await page.reload()
    const question = page.getByRole('region', { name: 'Shop refund to answer' })
    await expect(question).toContainText('Paid £45.00, requested £48.00')
    await expect(question.getByRole('button', { name: 'The rest follows (£3.00)' })).toBeVisible()
    await expect(question.getByRole('button', { name: 'This is a separate refund' })).toBeVisible()
    // No second way to record the money while the question is open.
    await expect(toPay).toContainText('A WooCommerce refund waits for an answer')
    await expect(toPay.getByRole('button', { name: 'Mark as paid' })).toHaveCount(0)
    await expect(page.getByText('Answer the question about the WooCommerce refund')).toBeVisible()
    await bothWidths(page, 'shop-payment-question')
    await question.getByRole('button', { name: '£45.00 is right' }).click()
    await expect(question).toHaveCount(0)
    await expect(page.getByText('Refunded, with VAT')).toBeVisible()
    await expect(page.getByText('A WooCommerce refund was matched to a refund of this case', { exact: false })).toBeVisible()
    const [refund] = await db.salesOrderRefund.findMany({ where: { orderId: order.id, deletedAt: null } })
    expect([refund!.paymentState, refund!.externalRefundId, Number(refund!.paidGrossForeign)]).toEqual(['SETTLED', Number(stamp), 45])
    await bothWidths(page, 'shop-payment-answered')
  } finally {
    await setSwitch('false')
    await disconnect()
    await db.taxRate.update({ where: { id: rate.id }, data: { active: false } })
    await db.$disconnect()
  }
})
