import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { addStockAdjustment, createSimpleProduct, uniqueSuffix } from './helpers'

const databaseUrl = process.env.DATABASE_URL!

function psql(query: string) {
  return execFileSync('psql', [databaseUrl, '-At', '-c', query], { encoding: 'utf8' }).trim()
}

test.describe.serial('goods-in sorting', () => {
  test('sorts one item to restock', async ({ page }) => {
    const suffix = uniqueSuffix().replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()
    const goodsInCode = `GIN${suffix}`
    const restockCode = `RES${suffix}`
    const restockName = `Restock ${suffix}`
    const goodsInId = `gi${suffix}`.toLowerCase()
    psql(`
      insert into warehouses (id, code, name, type, "availableForSale", "availableForPurchaseOrders", "updatedAt")
      values ('${goodsInId}', '${goodsInCode}', 'Goods in ${suffix}', 'STANDARD', false, true, now()),
             ('res${suffix.toLowerCase()}', '${restockCode}', '${restockName}', 'RESTOCK', true, true, now());
    `)

    const product = await createSimpleProduct(page, { price: '7.50' })
    const barcode = `9${suffix}0${Date.now().toString().slice(-6)}`
    psql(`update products set barcode = '${barcode}' where sku = '${product.sku}';`)
    await addStockAdjustment(page, product.sku, 3, goodsInCode)

    psql(`
      insert into settings (key, value, "updatedAt") values ('goods_in_warehouse_id', '${goodsInId}', now())
      on conflict (key) do update set value = excluded.value, "updatedAt" = now();
    `)

    await page.goto('/stock-control/goods-in')
    await expect(page.getByRole('heading', { name: 'Goods in' })).toBeVisible()
    await page.getByLabel(/scan or type a barcode or sku/i).fill(barcode)
    await page.keyboard.press('Enter')

    await expect(page.getByTestId(`goods-in-row-${product.sku}`)).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByLabel('Quantity')).toHaveValue('1')
    await page.getByRole('button', { name: 'Restock', exact: true }).click()

    await expect(page.getByRole('status')).toHaveText(`Moved 1 × ${product.sku} to ${restockName}`)
    await expect(page.getByTestId(`goods-in-row-${product.sku}`)).toContainText('2')
  })
})
