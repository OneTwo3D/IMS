import { execFileSync } from 'node:child_process'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'

import { PRODUCT_MASTER_GROUPS } from '../lib/domain/product-master/groups'
import { createInventoryProduct, openInventoryProduct, uniqueSuffix } from './helpers'

// The product editor in a browser. It switches `product_editor_enabled` on for the whole instance, which changes the product list and the product page, so it runs with the specs that
// change settings (playwright.config.ts), one test at a time.

const psql = (query: string) => execFileSync('psql', [process.env.DATABASE_URL!, '-At', '-c', query], { encoding: 'utf8' }).trim()
const set = (key: string, value: string) => psql(`insert into settings (key, value, "updatedAt") values ('${key}', '${value}', now()) on conflict (key) do update set value = excluded.value, "updatedAt" = now();`)
const clear = () => psql(`delete from settings where key in ('product_editor_enabled', 'product_master_groups');`)

test.describe.configure({ mode: 'serial' })
test.beforeAll(() => {
  set('product_editor_enabled', 'true')
  set('product_master_groups', JSON.stringify(Object.fromEntries(PRODUCT_MASTER_GROUPS.map((group) => [group, 'ims']))))
})
test.afterAll(clear)

async function openEditor(page: Page) {
  const product = await createInventoryProduct(page, { type: 'SIMPLE' })
  await openInventoryProduct(page, product.sku)
  await page.getByRole('link', { name: 'Webshop page' }).click()
  await expect(page.getByRole('heading', { level: 1, name: `Webshop page of ${product.name}` })).toBeVisible()
  return product
}
const id = (page: Page) => new URL(page.url()).pathname.split('/')[2]!
const stored = (productId: string, locale: string, column: string) => psql(`select ${column} from product_copies where "productId" = '${productId}' and locale = '${locale}';`)
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true })
const toolbar = (page: Page, label: string) => page.getByRole('group', { name: `Formatting of ${label}` })

async function startCopy(page: Page, name: string) {
  await field(page, 'Name').fill(name)
  await field(page, 'Address (slug)').fill(`e2e-${uniqueSuffix()}`)
}

test('write, save, approve and publish; then a translation goes out of date when the English text changes', async ({ page }) => {
  test.setTimeout(180_000)
  await openEditor(page)
  await startCopy(page, 'Brass nozzle')
  await field(page, 'Long description').click()
  await page.keyboard.type('A hard wearing nozzle.')
  await page.getByRole('button', { name: 'Save English' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  await expect(page.getByText('Not published', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Approved.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(page.getByText('Published, version 1.')).toBeVisible()
  // The saved text is in the preview frame.
  await expect(page.frameLocator('iframe[title="Preview of the English page"]').getByText('A hard wearing nozzle.')).toBeVisible()

  await page.getByRole('tab', { name: /^German/ }).click()
  await startCopy(page, 'Messingdüse')
  await page.getByRole('button', { name: 'Save German' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()

  await page.getByRole('tab', { name: /^English/ }).click()
  await field(page, 'Name').fill('Brass nozzle 0.4 mm')
  // Another language does not lose what is typed.
  await page.getByRole('tab', { name: /^German/ }).click()
  await page.getByRole('tab', { name: /^English.*not saved/ }).click()
  await expect(field(page, 'Name')).toHaveValue('Brass nozzle 0.4 mm')
  // Leaving the page asks first, and stays on refusal.
  page.once('dialog', (dialog) => void dialog.dismiss())
  await page.getByRole('link', { name: 'Product', exact: true }).click()
  await expect(field(page, 'Name')).toHaveValue('Brass nozzle 0.4 mm')
  await page.getByRole('button', { name: 'Save English' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  await expect(page.getByRole('tab', { name: /^German.*out of date/ })).toBeVisible()
  await page.getByRole('tab', { name: /^German/ }).click()
  await expect(page.getByText(/Changed in English: Name/)).toBeVisible()
})

test('tables and shortcodes are shown as blocks and come back unchanged from a save', async ({ page }) => {
  test.setTimeout(120_000)
  await openEditor(page)
  await startCopy(page, 'Blocks')
  const long = toolbar(page, 'Long description')
  await long.getByRole('button', { name: 'Source' }).click()
  await field(page, 'Long description, source text').fill('<p>Before</p><table><tbody><tr><td>cell</td></tr></tbody></table><p>[gswpts_table id=&quot;3&quot;]</p><p>After</p>')
  await long.getByRole('button', { name: 'Source' }).click()
  await expect(page.getByText('kept as it is, changed only in the source view')).toHaveCount(2)
  await page.getByRole('button', { name: 'Save English' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  const first = stored(id(page), 'en', 'description')
  expect(first).toContain('<table>')
  expect(first).toContain('[gswpts_table id=')

  // Opening and saving something else leaves the text exactly as it was.
  await page.reload()
  await field(page, 'Name').fill('Blocks, renamed')
  await page.getByRole('button', { name: 'Save English' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  expect(stored(id(page), 'en', 'description')).toBe(first)

  // Typing beside the blocks keeps them.
  await field(page, 'Long description, part 1').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' the table')
  await page.getByRole('button', { name: 'Save English' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  expect(stored(id(page), 'en', 'description')).toBe(first.replace('Before', 'Before the table'))
})

test('the text field, the language tabs and the order of rows work from the keyboard', async ({ page }) => {
  test.setTimeout(120_000)
  await openEditor(page)
  await startCopy(page, 'Keyboard')

  await field(page, 'Short description').focus()
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.type('Bold words')
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByLabel('Link address').fill('https://example.test/a')
  await page.keyboard.press('Enter')

  await page.getByRole('button', { name: 'Add a row' }).press('Enter')
  await page.getByRole('button', { name: 'Add a row' }).press('Enter')
  await field(page, 'Label of row 1').fill('Thread')
  await field(page, 'Value of row 1').fill('M6')
  await field(page, 'Label of row 2').fill('Size')
  await field(page, 'Value of row 2').fill('0.4 mm')
  await page.getByRole('button', { name: 'Move row 2 up' }).press('Enter')
  await expect(field(page, 'Label of row 1')).toHaveValue('Size')
  await page.getByRole('button', { name: 'Save English' }).press('Enter')
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  expect(stored(id(page), 'en', '"shortDescription"')).toMatch(/<(strong|b)>Bold words/)
  expect(stored(id(page), 'en', 'specs')).toMatch(/Size.*Thread/)

  await page.getByRole('tab', { name: /^English/ }).focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('tab', { name: /^German/ })).toHaveAttribute('aria-selected', 'true')
})

test('the list says what is published, and the editor, the tags and the list have no serious accessibility violation', async ({ page }) => {
  test.setTimeout(120_000)
  const product = await openEditor(page)
  const axe = async (name: string) => {
    await expect(page.locator('[data-slot="skeleton"], .animate-pulse, .animate-spin')).toHaveCount(0)
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
    const blocking = results.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    expect(blocking.map((violation) => `${name}: ${violation.id}, e.g. ${violation.nodes[0]?.target.join(' ')}`)).toEqual([])
  }
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await axe('editor')
  await page.goto(`/inventory?search=${encodeURIComponent(product.sku)}`)
  await expect(page.getByRole('columnheader', { name: 'Shop' })).toBeVisible()
  await expect(page.getByRole('row', { name: new RegExp(product.sku) }).getByText('Not published')).toBeVisible()
  await axe('product list')
  await page.getByRole('link', { name: 'Tags' }).click()
  await page.getByRole('button', { name: 'New tag' }).click()
  await axe('tag dialog')
})

test('switched off, the editor and the tag screen are not found and the product page has no tabs', async ({ page }) => {
  const product = await createInventoryProduct(page, { type: 'SIMPLE' })
  await openInventoryProduct(page, product.sku)
  const path = new URL(page.url()).pathname
  clear()
  await page.reload()
  await expect(page.getByRole('link', { name: 'Webshop page' })).toHaveCount(0)
  for (const address of [`${path}/editor`, '/inventory/tags']) {
    await page.goto(address)
    await expect(page.getByText(/not found|could not be found/i).first()).toBeVisible()
  }
})
