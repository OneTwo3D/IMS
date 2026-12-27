import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createSimpleProduct, uniqueSuffix } from './helpers'

const databaseUrl = process.env.DATABASE_URL!
/** Set to a folder to keep screenshots of the page and the dialogs. */
const shots = process.env.E2E_SCREENSHOT_DIR

function psql(query: string) {
  return execFileSync('psql', [databaseUrl, '-At', '-c', query], { encoding: 'utf8' }).trim()
}

async function shot(page: Page, name: string) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true })
}

const clearSetting = () => psql(`delete from settings where key = 'po_short_write_off_reason_id';`)

test.describe.serial('closing missing units of a purchase order line', () => {
  test.beforeAll(clearSetting)
  test.afterAll(clearSetting)

  test('closes as a supplier refund and as written off, and undoes both', async ({ page }) => {
    test.setTimeout(180_000)
    const suffix = uniqueSuffix().replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()
    const id = suffix.toLowerCase()
    const reason = `Never delivered ${suffix}`
    const product = await createSimpleProduct(page, { price: '7.50' })
    const productId = psql(`select id from products where sku = '${product.sku}';`)
    psql(`
      insert into warehouses (id, code, name, type, "availableForSale", "availableForPurchaseOrders", "updatedAt")
      values ('wh${id}', 'SHT${suffix}', 'Short closing test ${suffix}', 'STANDARD', false, true, now());
      insert into suppliers (id, name, currency, "updatedAt") values ('su${id}', 'Short Supplier ${suffix}', 'GBP', now());
      insert into purchase_orders (id, reference, "supplierId", status, currency, "fxRateToBase", "subtotalForeign", "subtotalBase", "totalForeign", "totalBase", "destinationWarehouseId", "updatedAt")
      values ('po${id}', 'PO-SHT-${suffix}', 'su${id}', 'PO_SENT', 'GBP', 1, 100, 100, 100, 100, 'wh${id}', now());
      insert into purchase_order_lines (id, "poId", "productId", qty, "unitCostForeign", "unitCostBase", "landedUnitCostBase", "totalForeign", "totalBase")
      values ('pl${id}', 'po${id}', '${productId}', 10, 10, 10, 10, 100, 100);
      insert into adjustment_reasons (id, name, account_code, direction, "updatedAt") values ('ar${id}', '${reason}', '6900', 'REDUCES', now());
    `)
    const orderPath = `/purchase-orders/po${id}`
    const lineFacts = () => psql(`select "qtyClosedShort"::int || ' ' || "qtyClosedBilled"::int from purchase_order_lines where id = 'pl${id}';`)

    await page.goto(orderPath)
    await page.getByRole('button', { name: 'Receive Goods' }).click()
    const receive = page.getByRole('dialog')
    await receive.locator('input[type="number"]').first().fill('8')
    await receive.getByRole('button', { name: /receive|confirm/i }).last().click()
    await expect(receive).toBeHidden()
    // All 10 billed, 8 arrived.
    psql(`
      insert into purchase_invoices (id, "poId", "invoiceNumber", "invoiceDate", "subtotalForeign", "subtotalBase", "taxForeign", "taxBase", "totalForeign", "totalBase", "fxRateToBase", "updatedAt")
      values ('in${id}', 'po${id}', 'B-${suffix}', now(), 100, 100, 0, 0, 100, 100, 1, now());
      insert into purchase_invoice_lines (id, "invoiceId", "poLineId", description, "qtyBilled", "unitCostForeign", "totalForeign", "totalBase")
      values ('il${id}', 'in${id}', 'pl${id}', 'goods', 10, 10, 100, 100);
    `)
    await page.reload()

    const openDialog = async () => {
      await page.getByRole('button', { name: `Actions for ${product.sku}` }).click()
      await page.getByRole('menuitem', { name: 'Close missing units' }).click()
      return page.getByRole('dialog')
    }

    // No write-off reason yet: written off cannot be chosen, and the dialog says where to set it.
    let dialog = await openDialog()
    await expect(dialog).toContainText('2 of 10 have not arrived')
    await expect(dialog.getByRole('radio', { name: 'Written off' })).toBeDisabled()
    await expect(dialog).toContainText('Choose a write-off reason under Settings, Inventory.')
    await shot(page, 'dialog-no-reason')

    await dialog.getByRole('radio', { name: 'Supplier refund' }).check()
    await dialog.getByLabel('Units to close').fill('1')
    await expect(dialog.getByTestId('short-closing-result')).toContainText(`1 unit was billed on B-${suffix}.`)
    await expect(dialog.getByTestId('short-closing-result')).toContainText('A draft credit note of')
    await shot(page, 'dialog-supplier-refund')
    await dialog.getByRole('button', { name: 'Close 1 unit' }).click()
    await expect(dialog).toBeHidden()

    await expect(page.getByText('1 closed: supplier refund, waiting for credit note')).toBeVisible()
    await expect(page.getByText('For closed units. To remove it, undo the closing.')).toBeVisible()
    await expect(page.getByRole('button', { name: /^Discard draft credit note/ })).toHaveCount(0)
    expect(lineFacts()).toBe('1 1')

    // Entering the supplier's credit note: the waiting unit is listed and ticked, and the amount must match it.
    await page.getByRole('button', { name: 'Record credit note' }).click()
    let record = page.getByRole('dialog')
    const tick = record.getByRole('checkbox', { name: new RegExp(`1 x ${product.sku}`) })
    await expect(tick).toBeChecked()
    await record.getByLabel('Amount (GBP)').fill('9')
    await record.getByRole('button', { name: 'Record (draft)' }).click()
    await expect(record).toContainText('The supplier credited 9.00, but this 1 unit is 10.00.')
    await tick.uncheck()
    await expect(record.getByRole('button', { name: 'Record (draft)' })).toBeDisabled()
    await expect(record.getByRole('checkbox', { name: 'This credit note is for something else' })).toBeVisible()
    await shot(page, 'record-unticked')
    await tick.check()
    await record.getByLabel('Amount (GBP)').fill('10')
    await record.getByLabel('Supplier credit note number (optional)').fill(`CN-${suffix}`)
    await shot(page, 'record-ticked')
    await record.getByRole('button', { name: 'Record (draft)' }).click()
    await expect(record).toBeHidden()
    await expect(page.getByText('Linked to closed units.')).toBeVisible()
    await expect(page.getByText('1 closed: supplier refund, credit note entered, not posted yet')).toBeVisible()

    // Discarding the entered note leaves the unit waiting; a draft can then be made from the line, on a phone too.
    await page.getByRole('button', { name: /^Discard draft credit note/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard draft' }).click()
    await expect(page.getByText('1 closed: supplier refund. Waiting for a credit note')).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, 'phone-waiting-for-note')
    await page.getByRole('button', { name: 'Link or draft credit note' }).click()
    const link = page.getByRole('dialog')
    await expect(link.getByRole('checkbox', { name: new RegExp(`1 x ${product.sku}`) })).toBeChecked()
    await expect(link.getByRole('radio', { name: 'Draft a new credit note' })).toBeChecked()
    await shot(page, 'phone-link-or-draft')
    await link.getByRole('button', { name: 'Draft credit note' }).click()
    await expect(link).toBeHidden()
    await page.setViewportSize({ width: 1400, height: 900 })
    await expect(page.getByText('1 closed: supplier refund, waiting for credit note')).toBeVisible()
    await shot(page, 'page-drafted-again')

    await page.goto('/settings/inventory')
    await page.getByLabel('Write-off reason for missing purchase order units').selectOption({ label: reason })
    await page.getByLabel('Write-off reason for missing purchase order units').locator('..').getByRole('button', { name: 'Save' }).click()
    await expect(page.getByText('Saved.')).toBeVisible()
    await page.goto(orderPath)

    dialog = await openDialog()
    await expect(dialog).toContainText('1 of 10 has not arrived')
    await dialog.getByRole('radio', { name: 'Written off' }).check()
    await expect(dialog.getByTestId('short-closing-result')).toContainText(`1 unit was billed on B-${suffix}.`)
    await expect(dialog.getByTestId('short-closing-result')).toContainText('it becomes Received')
    await shot(page, 'dialog-written-off')
    await dialog.getByRole('button', { name: 'Close 1 unit' }).click()
    await expect(dialog).toBeHidden()

    await expect(page.getByText('1 closed: written off')).toBeVisible()
    // IMS never posted this bill, so it says what is left to check, and keeps saying it until dismissed.
    await expect(page.getByText(/was not posted by IMS, so IMS wrote no journal/)).toBeVisible()
    await expect(page.getByRole('button', { name: `Actions for ${product.sku}` })).toHaveCount(0)
    await expect(page.getByTestId('po-line-closed-units').getByRole('button', { name: 'Undo' })).toHaveCount(1)
    expect(lineFacts()).toBe('2 2')
    expect(psql(`select status from purchase_orders where id = 'po${id}';`)).toBe('RECEIVED')
    await shot(page, 'page-closed')

    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, 'phone-page-closed')

    const undo = async () => {
      await page.getByTestId('po-line-closed-units').getByRole('button', { name: 'Undo' }).click()
      const confirm = page.getByRole('dialog')
      await expect(confirm).toContainText('The order will wait for this unit again.')
      return confirm
    }
    let confirm = await undo()
    await expect(confirm).toContainText('The write-off is reversed.')
    await shot(page, 'phone-undo-dialog')
    await confirm.getByRole('button', { name: 'Undo closing' }).click()
    await expect(confirm).toBeHidden()
    await expect(page.getByText('1 closed: written off')).toHaveCount(0)

    dialog = await openDialog()
    await dialog.getByRole('radio', { name: 'Written off' }).check()
    await expect(dialog.getByTestId('short-closing-result')).toBeVisible()
    await shot(page, 'phone-dialog')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await page.setViewportSize({ width: 1400, height: 900 })

    confirm = await undo()
    await expect(confirm).toContainText('The draft credit note is deleted.')
    await shot(page, 'undo-dialog')
    await confirm.getByRole('button', { name: 'Undo closing' }).click()
    await expect(confirm).toBeHidden()
    await expect(page.getByTestId('po-line-closed-units')).toHaveCount(0)
    expect(lineFacts()).toBe('0 0')
    expect(psql(`select count(*) from supplier_credit_notes where "poId" = 'po${id}';`)).toBe('0')
    expect(psql(`select status from purchase_orders where id = 'po${id}';`)).toBe('PARTIALLY_RECEIVED')

    // A note already on the order can be chosen while closing; undoing keeps it.
    await page.getByRole('button', { name: 'Record credit note' }).click()
    record = page.getByRole('dialog')
    await record.getByLabel('Amount (GBP)').fill('10')
    await record.getByLabel('Supplier credit note number (optional)').fill(`EARLY-${suffix}`)
    await record.getByRole('button', { name: 'Record (draft)' }).click()
    await expect(record).toBeHidden()
    dialog = await openDialog()
    await dialog.getByRole('radio', { name: 'Supplier refund' }).check()
    await dialog.getByLabel('Units to close').fill('1')
    await expect(dialog).toContainText('Is one of these credit notes for the missing units?')
    await dialog.getByRole('radio', { name: new RegExp(`EARLY-${suffix}`) }).check()
    await shot(page, 'dialog-choose-note')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, 'phone-dialog-choose-note')
    await page.setViewportSize({ width: 1400, height: 900 })
    await dialog.getByRole('button', { name: 'Close 1 unit' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByText('1 closed: supplier refund, credit note entered, not posted yet')).toBeVisible()
    confirm = await undo()
    await expect(confirm).toContainText('The credit note that was entered is kept and no longer linked to these units.')
    await shot(page, 'undo-keeps-note')
    await confirm.getByRole('button', { name: 'Undo closing' }).click()
    await expect(confirm).toBeHidden()
    expect(psql(`select count(*) from supplier_credit_notes where "poId" = 'po${id}';`)).toBe('1')

    // A bill its credit notes already cover: nothing is drafted, and one of them can still be linked from the line.
    psql(`
      insert into supplier_credit_notes (id, "poId", "purchaseInvoiceId", "supplierId", reference, "amountForeign", "amountBase", currency, "fxRateToBase", "updatedAt")
      select 'full${id}', "poId", "purchaseInvoiceId", "supplierId", 'FULL-${suffix}', 90, 90, currency, 1, now() from supplier_credit_notes where "poId" = 'po${id}';
    `)
    await page.reload()
    dialog = await openDialog()
    await dialog.getByRole('radio', { name: 'Supplier refund' }).check()
    await dialog.getByLabel('Units to close').fill('1')
    await expect(dialog.getByRole('radio', { name: 'No, draft a new credit note' })).toBeChecked()
    await dialog.getByRole('button', { name: 'Close 1 unit' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByTestId('po-line-closed-units')).toContainText('its credit notes already cover it')
    await expect(page.getByTestId('po-line-closed-units')).not.toContainText('Waiting for a credit note')
    await shot(page, 'page-covered-bill')
    await page.getByRole('button', { name: 'Link or draft credit note' }).click()
    const covered = page.getByRole('dialog')
    await covered.getByRole('radio', { name: new RegExp(`EARLY-${suffix}`) }).check()
    await shot(page, 'link-covered-bill')
    await covered.getByRole('button', { name: 'Link credit note' }).click()
    await expect(covered).toBeHidden()
    await expect(page.getByText('1 closed: supplier refund, credit note entered, not posted yet')).toBeVisible()
    confirm = await undo()
    await confirm.getByRole('button', { name: 'Undo closing' }).click()
    await expect(confirm).toBeHidden()
    psql(`delete from supplier_credit_notes where id = 'full${id}';`)

    // With two bills the credit note card asks which one.
    psql(`
      insert into purchase_invoices (id, "poId", "invoiceNumber", "invoiceDate", "subtotalForeign", "subtotalBase", "taxForeign", "taxBase", "totalForeign", "totalBase", "fxRateToBase", "updatedAt")
      values ('i2${id}', 'po${id}', 'C-${suffix}', now(), 5, 5, 0, 0, 5, 5, 1, now());
    `)
    await page.reload()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: 'Record credit note' }).click()
    record = page.getByRole('dialog')
    await expect(record.getByLabel('Against bill')).toHaveValue('')
    await record.getByLabel('Amount (GBP)').fill('5')
    await record.getByRole('button', { name: 'Record (draft)' }).click()
    await expect(record).toContainText('Choose which bill this credit note is for.')
    await shot(page, 'phone-credit-which-bill')
    await record.getByLabel('Against bill').selectOption('i2' + id)
    await record.getByRole('button', { name: 'Record (draft)' }).click()
    await expect(record).toBeHidden()
    expect(psql(`select "purchaseInvoiceId" from supplier_credit_notes where "poId" = 'po${id}' and "amountForeign" = 5;`)).toBe('i2' + id)
  })
})
