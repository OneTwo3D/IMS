import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createSimpleProduct, uniqueSuffix } from './helpers'

const databaseUrl = process.env.DATABASE_URL!

function psql(query: string) {
  return execFileSync('psql', [databaseUrl, '-At', '-c', query], { encoding: 'utf8' }).trim()
}

test.describe.serial('supplier returns', () => {
  test('books a return, sees it in the list and marks it shipped', async ({ page }) => {
    const suffix = uniqueSuffix().replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()
    const id = suffix.toLowerCase()
    const supplierName = `Return Supplier ${suffix}`
    const reference = `PO-RET-${suffix}`
    const product = await createSimpleProduct(page, { price: '7.50' })
    const productId = psql(`select id from products where sku = '${product.sku}';`)
    psql(`
      insert into warehouses (id, code, name, type, "availableForSale", "availableForPurchaseOrders", "updatedAt")
      values ('wh${id}', 'RET${suffix}', 'Returns test ${suffix}', 'STANDARD', false, true, now());
      insert into suppliers (id, name, currency, "updatedAt") values ('su${id}', '${supplierName}', 'GBP', now());
      insert into purchase_orders (id, reference, "supplierId", status, currency, "fxRateToBase", "subtotalForeign", "subtotalBase", "totalForeign", "totalBase", "destinationWarehouseId", "updatedAt")
      values ('po${id}', '${reference}', 'su${id}', 'PO_SENT', 'GBP', 1, 10, 10, 10, 10, 'wh${id}', now());
      insert into purchase_order_lines (id, "poId", "productId", qty, "unitCostForeign", "unitCostBase", "landedUnitCostBase", "totalForeign", "totalBase")
      values ('pl${id}', 'po${id}', '${productId}', 5, 2, 2, 2, 10, 10);
    `)

    await page.goto(`/purchase-orders/po${id}`)
    await page.getByRole('button', { name: 'Receive Goods' }).click()
    const receive = page.getByRole('dialog')
    await receive.getByRole('button', { name: 'Receive all remaining' }).click()
    await receive.getByRole('button', { name: /receive|confirm/i }).last().click()
    await expect(receive).toBeHidden()

    await page.getByRole('button', { name: 'Return Items' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('#returnReason').fill('Arrived damaged')
    await dialog.locator('input[type="number"]').fill('2')
    await dialog.getByRole('button', { name: 'Confirm Return' }).click()
    await expect(dialog).toBeHidden()
    await page.getByRole('button', { name: 'Returns (1)' }).click()
    await expect(page.getByText('Waiting to be shipped to the supplier')).toBeVisible()

    await page.getByRole('link', { name: 'Supplier Returns' }).last().click()
    await expect(page.getByRole('heading', { name: 'Supplier Returns', exact: true })).toBeVisible()
    const waiting = page.getByRole('group', { name: `${supplierName}, waiting` })
    await expect(waiting).toContainText(reference)
    await expect(waiting).toContainText(product.sku)
    await expect(waiting.getByRole('button', { name: 'Mark as shipped' })).toBeDisabled()
    await waiting.getByRole('checkbox').check()

    const notePromise = page.waitForEvent('popup')
    await waiting.getByRole('button', { name: 'Returns note' }).click()
    await (await notePromise).close()

    await waiting.getByRole('button', { name: 'Mark as shipped' }).click()
    const ship = page.getByRole('dialog')
    await expect(ship).toContainText('nothing is moved or posted now')
    await ship.getByLabel('Carrier (optional)').fill('DPD')
    await ship.getByLabel('Tracking number (optional)').fill(`TRK${suffix}`)
    await ship.getByRole('button', { name: 'Confirm shipped' }).click()
    await expect(ship).toBeHidden()

    const shipped = page.getByRole('group', { name: `${supplierName}, shipped` })
    await expect(shipped).toContainText(`DPD TRK${suffix}`)
    await expect(page.getByRole('group', { name: `${supplierName}, waiting` })).toHaveCount(0)
    expect(psql(`select state || ' ' || "trackingNumber" from purchase_returns where "poId" = 'po${id}';`)).toBe(`SHIPPED TRK${suffix}`)
  })

  test('changes an awaited replacement to a credit', async ({ page }) => {
    const suffix = uniqueSuffix().replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()
    const id = suffix.toLowerCase()
    const product = await createSimpleProduct(page, { price: '7.50' })
    const productId = psql(`select id from products where sku = '${product.sku}';`)
    psql(`
      insert into warehouses (id, code, name, type, "availableForSale", "availableForPurchaseOrders", "updatedAt")
      values ('wh${id}', 'REP${suffix}', 'Replacement test ${suffix}', 'STANDARD', false, true, now());
      insert into suppliers (id, name, currency, "updatedAt") values ('su${id}', 'Replacement Supplier ${suffix}', 'GBP', now());
      insert into purchase_orders (id, reference, "supplierId", status, currency, "fxRateToBase", "subtotalForeign", "subtotalBase", "totalForeign", "totalBase", "destinationWarehouseId", "updatedAt")
      values ('po${id}', 'PO-REP-${suffix}', 'su${id}', 'PO_SENT', 'GBP', 1, 10, 10, 10, 10, 'wh${id}', now());
      insert into purchase_order_lines (id, "poId", "productId", qty, "unitCostForeign", "unitCostBase", "landedUnitCostBase", "totalForeign", "totalBase")
      values ('pl${id}', 'po${id}', '${productId}', 5, 2, 2, 2, 10, 10);
    `)

    await page.goto(`/purchase-orders/po${id}`)
    await page.getByRole('button', { name: 'Receive Goods' }).click()
    const receive = page.getByRole('dialog')
    await receive.getByRole('button', { name: 'Receive all remaining' }).click()
    await receive.getByRole('button', { name: /receive|confirm/i }).last().click()
    await expect(receive).toBeHidden()

    await page.getByRole('button', { name: 'Return Items' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('#returnReason').fill('Arrived damaged')
    await dialog.getByLabel('Replacement').check()
    await dialog.locator('input[type="number"]').fill('2')
    await dialog.getByRole('button', { name: 'Confirm Return' }).click()
    await expect(dialog).toBeHidden()

    await page.getByRole('button', { name: 'Returns (1)' }).click()
    await expect(page.locator('span').filter({ hasText: /^2 awaiting replacement$/ })).toBeVisible()
    await page.getByRole('button', { name: 'Supplier will credit instead' }).click()
    const confirm = page.getByRole('dialog')
    await expect(confirm).toContainText('will be treated as returned for credit')
    await confirm.getByRole('button', { name: 'Supplier will credit instead' }).click()
    await expect(confirm).toBeHidden()

    await expect(page.getByText('Supplier to credit 2 instead of replacing')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Supplier will credit instead' })).toHaveCount(0)
    expect(psql(`select "qtyReopened"::int || ' ' || "qtyReturned"::int from purchase_order_lines where id = 'pl${id}';`)).toBe('0 2')
  })

  test('says so, and keeps saying it, when a conversion can draft no credit', async ({ page }) => {
    const suffix = uniqueSuffix().replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()
    const id = suffix.toLowerCase()
    const product = await createSimpleProduct(page, { price: '7.50' })
    const productId = psql(`select id from products where sku = '${product.sku}';`)
    psql(`
      insert into warehouses (id, code, name, type, "availableForSale", "availableForPurchaseOrders", "updatedAt")
      values ('wh${id}', 'REP${suffix}', 'Replacement test ${suffix}', 'STANDARD', false, true, now());
      insert into suppliers (id, name, currency, "updatedAt") values ('su${id}', 'Replacement Supplier ${suffix}', 'GBP', now());
      insert into purchase_orders (id, reference, "supplierId", status, currency, "fxRateToBase", "subtotalForeign", "subtotalBase", "totalForeign", "totalBase", "destinationWarehouseId", "updatedAt")
      values ('po${id}', 'PO-REP-${suffix}', 'su${id}', 'PO_SENT', 'GBP', 1, 10, 10, 10, 10, 'wh${id}', now());
      insert into purchase_order_lines (id, "poId", "productId", qty, "unitCostForeign", "unitCostBase", "landedUnitCostBase", "totalForeign", "totalBase")
      values ('pl${id}', 'po${id}', '${productId}', 5, 2, 2, 2, 10, 10);
    `)

    await page.goto(`/purchase-orders/po${id}`)
    await page.getByRole('button', { name: 'Receive Goods' }).click()
    const receive = page.getByRole('dialog')
    await receive.getByRole('button', { name: 'Receive all remaining' }).click()
    await receive.getByRole('button', { name: /receive|confirm/i }).last().click()
    await expect(receive).toBeHidden()

    await page.getByRole('button', { name: 'Return Items' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('#returnReason').fill('Arrived damaged')
    await dialog.getByLabel('Replacement').check()
    await dialog.locator('input[type="number"]').fill('2')
    await dialog.getByRole('button', { name: 'Confirm Return' }).click()
    await expect(dialog).toBeHidden()

    // Billed over two bills: no draft can be worked out.
    for (const [n, billed] of [[1, 3], [2, 2]]) {
      psql(`
        insert into purchase_invoices (id, "poId", "invoiceNumber", "invoiceDate", "subtotalForeign", "subtotalBase", "taxForeign", "taxBase", "totalForeign", "totalBase", "fxRateToBase", "updatedAt")
        values ('in${n}${id}', 'po${id}', 'B${n}-${suffix}', now(), ${billed * 2}, ${billed * 2}, 0, 0, ${billed * 2}, ${billed * 2}, 1, now());
        insert into purchase_invoice_lines (id, "invoiceId", "poLineId", description, "qtyBilled", "unitCostForeign", "totalForeign", "totalBase")
        values ('il${n}${id}', 'in${n}${id}', 'pl${id}', 'goods', ${billed}, 2, ${billed * 2}, ${billed * 2});
      `)
    }
    await page.reload()
    await page.getByRole('button', { name: 'Returns (1)' }).click()
    await expect(page.locator('span').filter({ hasText: /^2 awaiting replacement$/ })).toBeVisible()
    await page.getByRole('button', { name: 'Supplier will credit instead' }).click()
    const confirm = page.getByRole('dialog')
    await expect(confirm).toContainText('will be treated as returned for credit')
    await confirm.getByRole('button', { name: 'Supplier will credit instead' }).click()
    await expect(confirm).toBeHidden()

    await expect(page.getByText('Supplier to credit 2 instead of replacing')).toBeVisible()
    // The button is gone with the refresh; what it has to say is not.
    await expect(page.getByRole('alert').filter({ hasText: 'over more than one bill' })).toBeVisible()
    await expect(page.getByText('No draft supplier credit note is waiting.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Supplier will credit instead' })).toHaveCount(0)
    expect(psql(`select "qtyReopened"::int || ' ' || "qtyReturned"::int from purchase_order_lines where id = 'pl${id}';`)).toBe('0 2')
  })

  test('offers the rest of the order to bill after a posted credit, and counts stock-sync units as received', async ({ page }) => {
    test.setTimeout(90_000)
    // Create Bill shows only with an accounting connector switched on; this seed is the one that switches it on for a spec.
    execFileSync('npx', ['tsx', 'scripts/landed-cost-e2e-fixture.ts', 'seed', 'delivered'], { encoding: 'utf8' })
    const suffix = uniqueSuffix().replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()
    const id = suffix.toLowerCase()
    const product = await createSimpleProduct(page, { price: '7.50' })
    const productId = psql(`select id from products where sku = '${product.sku}';`)
    psql(`
      insert into warehouses (id, code, name, type, "availableForSale", "availableForPurchaseOrders", "updatedAt")
      values ('wh${id}', 'BIL${suffix}', 'Billing test ${suffix}', 'STANDARD', false, true, now());
      insert into suppliers (id, name, currency, "updatedAt") values ('su${id}', 'Billing Supplier ${suffix}', 'GBP', now());
      insert into purchase_orders (id, reference, "supplierId", status, currency, "fxRateToBase", "subtotalForeign", "subtotalBase", "totalForeign", "totalBase", "destinationWarehouseId", "updatedAt")
      values ('po${id}', 'PO-BIL-${suffix}', 'su${id}', 'PO_SENT', 'GBP', 1, 20, 20, 20, 20, 'wh${id}', now());
      insert into purchase_order_lines (id, "poId", "productId", qty, "unitCostForeign", "unitCostBase", "landedUnitCostBase", "totalForeign", "totalBase")
      values ('pl${id}', 'po${id}', '${productId}', 10, 2, 2, 2, 20, 20);
    `)
    const receiveUnits = async (qty: number) => {
      await page.getByRole('button', { name: 'Receive Goods' }).click()
      const receive = page.getByRole('dialog')
      await receive.locator('input[type="number"]').first().fill(String(qty))
      await receive.getByRole('button', { name: /receive|confirm/i }).last().click()
      await expect(receive).toBeHidden()
    }

    await page.goto(`/purchase-orders/po${id}`)
    await receiveUnits(4)
    psql(`
      insert into purchase_invoices (id, "poId", "invoiceNumber", "invoiceDate", "subtotalForeign", "subtotalBase", "taxForeign", "taxBase", "totalForeign", "totalBase", "fxRateToBase", "updatedAt")
      values ('in${id}', 'po${id}', 'B-${suffix}', now(), 8, 8, 0, 0, 8, 8, 1, now());
      insert into purchase_invoice_lines (id, "invoiceId", "poLineId", description, "qtyBilled", "unitCostForeign", "totalForeign", "totalBase")
      values ('il${id}', 'in${id}', 'pl${id}', 'goods', 4, 2, 8, 8);
    `)
    await page.reload()
    await page.getByRole('button', { name: 'Return Items' }).click()
    const giveBack = page.getByRole('dialog')
    await giveBack.locator('#returnReason').fill('Arrived damaged')
    await giveBack.locator('input[type="number"]').fill('1')
    await giveBack.getByRole('button', { name: 'Confirm Return' }).click()
    await expect(giveBack).toBeHidden()
    psql(`update supplier_credit_notes set status = 'POSTED' where "poId" = 'po${id}';`)
    await page.reload()
    await receiveUnits(6)
    // The bill dialog takes its lines from the page as it stands when opened.
    await page.reload()

    await page.getByRole('button', { name: 'Create Bill' }).click()
    const bill = page.getByRole('dialog')
    await expect(bill.getByRole('row').filter({ hasText: product.sku })).toContainText('6 / 10')
    await expect(bill).not.toContainText('booked in by the stock sync')
    await bill.getByRole('button', { name: 'Cancel' }).click()
    await expect(bill).toBeHidden()

    // Three of the ten are now recorded as booked in by the stock sync and on no receipt.
    psql(`
      update purchase_order_lines set "qtyReceived" = 7 where id = 'pl${id}';
      insert into wms_asn_maps (id, connector, "externalAsnId", "sourceType", "sourceId", "warehouseId", status, "updatedAt")
      values ('as${id}', 'mintsoft', 'asn-${id}', 'PURCHASE_ORDER', 'po${id}', 'wh${id}', 'OPEN', now());
      insert into wms_asn_line_maps (id, "asnMapId", "externalAsnLineId", "sourceType", "sourceLineId", "productId", sku, "expectedQty", "qtyAccountedViaSnapshot")
      values ('am${id}', 'as${id}', 'asn-${id}-1', 'PURCHASE_ORDER_LINE', 'pl${id}', '${productId}', '${product.sku}', 10, 3);
    `)
    await page.reload()
    await expect(page.getByRole('row').filter({ hasText: product.sku }).first().getByRole('cell', { name: '10', exact: true })).toHaveCount(2)
    await page.getByRole('button', { name: 'Create Bill' }).click()
    await expect(bill.getByRole('row').filter({ hasText: product.sku })).toContainText('3 / 10')
    await expect(bill).toContainText('They cannot be billed here yet')
    await bill.getByRole('button', { name: 'Cancel' }).click()
    await expect(bill).toBeHidden()

    await page.getByRole('button', { name: 'Return Items' }).click()
    await expect(giveBack.getByRole('row').filter({ hasText: product.sku }).getByRole('cell')).toContainText(['', '10', '1', '6'])
    await expect(giveBack).toContainText('They cannot be returned here yet')
  })
})
