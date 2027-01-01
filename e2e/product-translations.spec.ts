import { execFileSync } from 'node:child_process'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'

import { PRODUCT_MASTER_GROUPS } from '../lib/domain/product-master/groups'
import { createInventoryProduct, openInventoryProduct, uniqueSuffix } from './helpers'

// The translation review screen in a browser. Both switches are instance-wide, so it runs with the specs that change settings (playwright.config.ts), one test at a time.
// No machine is asked anywhere here: the drafts are texts typed into the editor and then marked in the database as a machine's, and "Draft again" is run without a key, which refuses
// before any call.

const psql = (query: string) => execFileSync('psql', [process.env.DATABASE_URL!, '-At', '-c', query], { encoding: 'utf8' }).trim()
const set = (key: string, value: string) => psql(`insert into settings (key, value, "updatedAt") values ('${key}', '${value}', now()) on conflict (key) do update set value = excluded.value, "updatedAt" = now();`)
const clear = () => psql(`delete from settings where key in ('product_editor_enabled', 'product_translation_enabled', 'product_master_groups');`)
/** Every draft left waiting by an earlier run would be opened as "the next one". */
const emptyTheList = () => psql(`update product_copies set state = 'APPROVED' where state = 'IN_REVIEW' and locale <> 'en';`)

test.describe.configure({ mode: 'serial' })
test.beforeAll(() => {
  set('product_editor_enabled', 'true')
  set('product_translation_enabled', 'true')
  set('product_master_groups', JSON.stringify(Object.fromEntries(PRODUCT_MASTER_GROUPS.map((group) => [group, 'ims']))))
  emptyTheList()
})
test.afterAll(clear)

const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true })
const started = (page: Page) => expect(page.locator('#product-editor')).not.toHaveAttribute('inert')
const settled = (page: Page) => expect.poll(() => page.evaluate('document.getAnimations().length')).toBe(0)

async function axe(page: Page) {
  await page.evaluate(() => document.fonts.ready)
  await settled(page)
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes[0]?.target.join(' ')}`)).toEqual([])
}

/** A product with an English text and a German one in review, marked as a machine's with the given findings. */
async function draftedProduct(page: Page, german: string, findings: unknown[] = []) {
  const product = await createInventoryProduct(page, { type: 'SIMPLE' })
  await openInventoryProduct(page, product.sku)
  await page.getByRole('link', { name: 'Webshop', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: product.name })).toBeVisible()
  await started(page)
  const productId = new URL(page.url()).pathname.split('/')[2]!
  for (const [language, name] of [['English', `English ${product.name}`], ['German', german]] as const) {
    await page.getByRole('tab', { name: new RegExp(`^${language}`) }).click()
    await field(page, 'Name').fill(name)
    await field(page, 'Address (slug)').fill(`e2e-${uniqueSuffix()}`)
    await page.getByRole('button', { name: `Save draft (${language})` }).click()
    await expect(page.getByText('Saved as a draft.')).toBeVisible()
  }
  await page.getByRole('button', { name: 'Send to review', exact: true }).click()
  await expect(page.getByText('Sent to review.')).toBeVisible()
  psql(`update product_copies set origin = 'machine', "lockedByPerson" = false, edited_here = false, findings = '${JSON.stringify(findings).replaceAll("'", "''")}' where "productId" = '${productId}' and locale = 'de';`)
  return { ...product, productId, english: `English ${product.name}` }
}
const stored = (productId: string, column: string) => psql(`select ${column} from product_copies where "productId" = '${productId}' and locale = 'de';`)

/** A download of the product, with a title that its German draft proposes. */
function proposedDownload(productId: string) {
  const suffix = uniqueSuffix()
  const mediaId = `e2e-media-${suffix}`
  psql(`insert into product_media (id, "productId", kind, "storageKey", "bytesSha256", mime, bytes, title) values ('${mediaId}', '${productId}', 'download', 'e2e/${suffix}/manual.pdf', '${suffix}', 'application/pdf', 1, '{"en": "Manual"}');`)
  const propose = (text: string) => psql(`update product_copies set media_texts = '[{"mediaId": "${mediaId}", "field": "title", "source": "Manual", "text": "${text}"}]', version = version + 1 where "productId" = '${productId}' and locale = 'de';`)
  propose('Anleitung')
  return { propose }
}

test('an action that gets no answer drops nothing that is typed; a changed proposal is not typed over', async ({ page }) => {
  test.setTimeout(240_000)
  const product = await draftedProduct(page, 'Ccc Maschinentext')
  const { propose } = proposedDownload(product.productId)
  await page.goto(`/inventory/translations?open=${product.productId}&of=de`)
  await expect(page.getByRole('heading', { level: 2, name: new RegExp(product.sku) })).toBeVisible()
  const title = page.getByRole('textbox', { name: /manual\.pdf/ })
  await expect(title).toHaveValue('Anleitung')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const failed = page.getByRole('article').getByRole('alert').filter({ hasText: 'did not get an answer' })
  const reads: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/inventory/translations') reads.push(request.url())
  })

  // Nothing typed: the action is cut off, and the screen reads itself again.
  await page.route('**/*', (route) => (route.request().method() === 'POST' ? route.abort() : route.continue()))
  await button('Send back').click()
  await expect(failed).toContainText('The page has been read again.')
  await expect.poll(() => reads.length).toBeGreaterThan(0)
  await expect(button('Read the page again')).toHaveCount(0)
  await page.unrouteAll()

  // A picture text typed: its box is closed while the action is held; cut off, nothing is read and the text stays.
  await title.fill('Handbuch')
  await button('Draft again').click()
  await expect(page.getByRole('dialog', { name: 'Draft this translation again?' })).toContainText('manual.pdf')
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(title).toHaveValue('Handbuch')
  let cut = () => {}
  const held = new Promise<void>((resolve) => { cut = resolve })
  await page.route('**/*', async (route) => {
    await held
    await route.abort()
  })
  reads.length = 0
  await button('Approve').click()
  await expect(title).toBeDisabled()
  cut()
  await expect(failed).toBeVisible()
  await page.waitForTimeout(3_000)
  expect(reads, 'the page was read again by itself').toEqual([])
  await expect(failed).toContainText('the page has not been read again')
  await expect(title).toHaveValue('Handbuch')
  await expect(title).toBeEnabled()
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await button('Read the page again').click()
  await expect(page.getByRole('dialog', { name: 'Read the page again?' })).toContainText('is lost')
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(title).toHaveValue('Handbuch')

  // The proposal changes behind the screen: what was typed is shown apart, and approval waits.
  propose('Bedienungsanleitung')
  await button('Approve').click()
  await expect(button('Use what was typed')).toBeVisible()
  await expect(button('Drop what was typed')).toBeVisible()
  await expect(button('Approve')).toBeDisabled()
  await expect(title).toHaveValue('Bedienungsanleitung')
  await axe(page)
  await button('Use what was typed').click()
  await expect(title).toHaveValue('Handbuch')
  await expect(button('Approve')).toBeEnabled()

  // A whole edited text, every request cut off: the text and the page stay.
  await button('Edit').click()
  await field(page, 'Name').fill('Ccc von Hand')
  await page.route('**/*', (route) => route.abort())
  reads.length = 0
  await button('Save').click()
  await expect(failed).toBeVisible()
  await page.waitForTimeout(3_000)
  expect(reads, 'the page was read again by itself').toEqual([])
  await expect(failed).toContainText('the page has not been read again')
  await expect(field(page, 'Name')).toHaveValue('Ccc von Hand')
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await button('Save').click()
  await expect(page.getByText('Saved as your own text.', { exact: false })).toBeVisible()
  expect(stored(product.productId, 'name')).toBe('Ccc von Hand')
  // Out of the way of the next test, which opens what waits.
  psql(`update product_copies set state = 'APPROVED' where "productId" = '${product.productId}' and locale = 'de';`)
})

test('list, open, edit, approve and send back', async ({ page }) => {
  test.setTimeout(240_000)
  const finding = { code: 'length', field: 'name', detail: 'A finding made for this test.' }
  const first = await draftedProduct(page, 'Aaa Maschinentext', [finding])
  const second = await draftedProduct(page, 'Bbb Maschinentext')

  proposedDownload(second.productId)

  // The editor says that it is a machine draft, and leads to the screen.
  await page.goto(`/inventory/${first.productId}/editor`)
  await started(page)
  await page.getByRole('tab', { name: /^German/ }).click()
  await expect(page.getByText('This German text is a machine draft waiting for review.', { exact: false })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Review it on the Translations screen' })).toBeVisible()

  await page.goto('/inventory')
  await page.getByRole('link', { name: 'Translations', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Translations' })).toBeVisible()
  const row = page.getByRole('link', { name: new RegExp(first.sku) })
  await expect(row).toContainText('German')
  await expect(row).toContainText('1 finding')
  await expect(row).toContainText('Last changed')
  // The list opens in English: no translated text in it.
  await expect(page.getByText('Maschinentext')).toHaveCount(0)
  await page.getByRole('navigation', { name: 'Language' }).getByRole('link', { name: 'French' }).click()
  await expect(page.getByRole('link', { name: new RegExp(first.sku) })).toHaveCount(0)
  await page.getByRole('navigation', { name: 'Language' }).getByRole('link', { name: 'German' }).click()
  await axe(page)

  await page.getByRole('link', { name: new RegExp(first.sku) }).click()
  await expect(page.getByRole('heading', { level: 2, name: new RegExp(first.sku) })).toBeVisible()
  await expect(page.getByText('Aaa Maschinentext')).toBeVisible()
  await expect(page.getByText('Approving does not publish. The page changes', { exact: false })).toBeVisible()
  await axe(page)
  // A finding at the top goes to its field.
  await page.getByRole('region', { name: '1 finding of the checks' }).getByRole('link', { name: 'Name' }).click()
  await expect(page.locator('#review-name')).toBeFocused()
  // Without a key a new draft is refused, before anything is asked of a machine.
  psql(`delete from settings where key = 'product_translation_api_key';`)
  await page.getByRole('button', { name: 'Draft again' }).click()
  await expect(page.getByRole('dialog', { name: 'Draft this translation again?' })).toContainText('is replaced')
  await page.getByRole('dialog').getByRole('button', { name: 'Draft again' }).click()
  await expect(page.getByRole('article').getByRole('alert')).toBeVisible()
  expect(stored(first.productId, 'name')).toBe('Aaa Maschinentext')

  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await field(page, 'Name').fill('Aaa von Hand')
  await axe(page)
  // Leaving with something typed asks first.
  page.once('dialog', (dialog) => void dialog.dismiss())
  await page.getByRole('link', { name: 'Back to the list' }).click()
  await expect(field(page, 'Name')).toHaveValue('Aaa von Hand')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Saved as your own text.', { exact: false })).toBeVisible()
  expect(stored(first.productId, 'name')).toBe('Aaa von Hand')
  expect(stored(first.productId, '"lockedByPerson"')).toBe('t')

  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: `Approved the German text of ${first.english}.` })).toContainText(second.english)
  await expect(page.locator('#review-item-title')).toBeFocused()
  expect(stored(first.productId, 'state')).toBe('APPROVED')

  await expect(page.getByRole('heading', { level: 2, name: new RegExp(second.sku) })).toBeVisible()
  // What is typed over a proposed text is not dropped without a question.
  await page.getByRole('textbox', { name: /manual\.pdf/ }).fill('Handbuch')
  await page.getByRole('button', { name: 'Send back', exact: true }).click()
  const question = page.getByRole('dialog', { name: 'Send this translation back?' })
  await expect(question).toContainText('manual.pdf')
  await axe(page)
  await question.getByRole('button', { name: 'Send back' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Sent back the German text of ${second.english}.` })).toBeVisible()
  expect(stored(second.productId, 'state')).toBe('DRAFT')
})

test('not found while translation is switched off', async ({ page }) => {
  set('product_translation_enabled', 'false')
  try {
    const answer = await page.goto('/inventory/translations')
    expect(answer?.status()).toBe(404)
    await page.goto('/inventory')
    await expect(page.getByRole('link', { name: 'Tags', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Translations', exact: true })).toHaveCount(0)
  } finally {
    set('product_translation_enabled', 'true')
  }
})
