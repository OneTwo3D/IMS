import { execFileSync } from 'node:child_process'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page, type Request } from '@playwright/test'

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
/** The words the screen asks with; the browser's own question at a reload has none. */
const ASKED = 'Changes on this page are not saved and will be lost. Leave the page?'
const NO_ANSWER = 'The action did not get an answer, and what is typed here is still here. Where you have been signed out, signing in again in another tab and repeating it here works.'
const isAction = (request: Request) => Boolean(request.headers()['next-action'])
/** Every server action waits this long, so that something can be done while it runs. */
const slowActions = (page: Page) => page.route('**/*', async (route) => {
  if (isAction(route.request())) await new Promise((done) => setTimeout(done, 3000))
  await route.continue()
})
/** A navigation inside the application, as a link of the router makes it. Tried until the page has started. */
async function routerPush(page: Page, path: string) {
  await expect(async () => {
    await page.evaluate((to) => (window as unknown as { next: { router: { push: (to: string) => void } } }).next.router.push(to), path)
    await expect(page.getByRole('heading', { level: 1, name: /^Webshop page of / })).toBeVisible({ timeout: 10_000 })
  }).toPass({ timeout: 90_000 })
}
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true })
const toolbar = (page: Page, label: string) => page.getByRole('group', { name: `Formatting of ${label}` })

/** Publishing shows what goes out and asks first. */
async function publish(page: Page) {
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Publish this product?' })
  await expect(dialog.getByText('English: new on the page')).toBeVisible()
  await expect(dialog.getByText('German: stays out, there is no text')).toBeVisible()
  await dialog.getByRole('button', { name: 'Publish now' }).click()
}

async function save(page: Page, language = 'English') {
  await page.getByRole('button', { name: `Save ${language}` }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
}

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
  await publish(page)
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

  // Saving the translation does not say that it was checked: the mark goes with the person's tick.
  await field(page, 'Name').fill('Messingdüse,')
  await save(page, 'German')
  expect(stored(id(page), 'de', 'stale')).toBe('t')
  const tick = page.getByRole('checkbox', { name: 'Checked against the English text' })
  await expect(tick).not.toBeChecked()
  await tick.check()
  await page.getByRole('button', { name: 'Mark as checked' }).click()
  await expect(page.getByText('Marked as checked.')).toBeVisible()
  expect(stored(id(page), 'de', 'stale')).toBe('f')

  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Approved.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back to draft' }).click()
  await expect(page.getByText('Set back to draft.')).toBeVisible()
  expect(stored(id(page), 'de', 'state')).toBe('DRAFT')
})

test('two formatting buttons in a row work on the text the person sees, and the cursor stays in a new list', async ({ page }) => {
  test.setTimeout(120_000)
  await openEditor(page)
  await startCopy(page, 'Toolbar')
  const long = toolbar(page, 'Long description')
  await field(page, 'Long description').click()
  await long.getByRole('button', { name: 'Heading 2' }).click()
  await page.keyboard.type('Title')
  await page.keyboard.press('Enter')
  await long.getByRole('button', { name: 'Paragraph' }).click()
  await page.keyboard.type('Body')
  await page.keyboard.press('Enter')
  await page.keyboard.type('one')
  await long.getByRole('button', { name: 'Bulleted list' }).click()
  await page.keyboard.type('X')
  await save(page)
  expect(stored(id(page), 'en', 'description')).toBe('<h2>Title</h2><p>Body</p><ul><li>oneX</li></ul>')

  await field(page, 'Short description').click()
  await page.keyboard.press('ControlOrMeta+u')
  await page.keyboard.type('under')
  await expect(page.getByText('Not kept when saved: underline.')).toBeVisible()
  // Saving keeps the focus on the button it was pressed on.
  await page.getByRole('button', { name: 'Save English' }).press('Enter')
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save English' })).toBeFocused()
})

test('the search and the browser Back ask before unsaved text is left, and Back after a save goes at once', async ({ page }) => {
  test.setTimeout(150_000)
  const product = await openEditor(page)
  const editorPath = new URL(page.url()).pathname
  await startCopy(page, 'Unsaved')
  const asked: string[] = []
  let answer = false
  page.on('dialog', (dialog) => {
    asked.push(dialog.message())
    void (answer ? dialog.accept() : dialog.dismiss())
  })

  await page.evaluate(() => history.back())
  await expect.poll(() => asked.length).toBe(1)
  await expect(field(page, 'Name')).toHaveValue('Unsaved')
  expect(new URL(page.url()).pathname).toBe(editorPath)

  const search = page.getByRole('combobox')
  await search.first().fill(product.sku)
  await page.getByRole('option', { name: new RegExp(product.sku) }).first().click()
  await expect.poll(() => asked.length).toBe(2)
  expect(new URL(page.url()).pathname).toBe(editorPath)
  await expect(field(page, 'Name')).toHaveValue('Unsaved')
  await page.keyboard.press('Escape')

  await save(page)
  await page.evaluate(() => history.back())
  await expect.poll(() => new URL(page.url()).pathname).not.toBe(editorPath)
  expect(asked).toHaveLength(2)

  await page.goto(editorPath)
  await field(page, 'Name').fill('Unsaved again')
  answer = true
  await page.evaluate(() => history.back())
  await expect.poll(() => new URL(page.url()).pathname).not.toBe(editorPath)
  expect(asked).toHaveLength(3)
})

test('Back asks also on a page the router brought, and goes on asking where the page could not be left', async ({ page, context }) => {
  test.setTimeout(180_000)
  await openEditor(page)
  const editorPath = new URL(page.url()).pathname
  const asked: string[] = []
  await page.goto('/inventory')
  await routerPush(page, editorPath)
  // The editor loads itself anew on such an arrival: typing waits for that.
  await page.waitForTimeout(3000)
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss() })
  await field(page, 'Name').fill('Arrived and typed')
  await page.evaluate(() => history.back())
  await expect.poll(() => asked).toEqual([ASKED])
  await expect(field(page, 'Name')).toHaveValue('Arrived and typed')
  expect(new URL(page.url()).pathname).toBe(editorPath)

  // Opened in a tab of its own, as from a link: there is nothing to go back to, so an accepted Leave goes nowhere.
  const [tab] = await Promise.all([context.waitForEvent('page'), page.evaluate((to) => { window.open(to, '_blank', 'noopener') }, editorPath)])
  await expect(field(tab, 'Name')).toBeVisible()
  expect(await tab.evaluate(() => history.length)).toBe(1)
  const questions: string[] = []
  let answer = true
  tab.on('dialog', (dialog) => { questions.push(dialog.message()); void (answer ? dialog.accept() : dialog.dismiss()) })
  await field(tab, 'Name').fill('In a new tab')
  await tab.evaluate(() => history.back())
  await expect.poll(() => questions).toEqual([ASKED])
  await tab.waitForTimeout(2000)
  answer = false
  await tab.evaluate(() => history.back())
  await expect.poll(() => questions).toEqual([ASKED, ASKED])
  // And reloading asks again.
  await tab.evaluate(() => location.reload())
  await expect.poll(() => questions.length).toBe(3)
  await expect(field(tab, 'Name')).toHaveValue('In a new tab')
  await tab.close({ runBeforeUnload: false })
})

test('after a reload, Back still leaves in one press', async ({ page }) => {
  test.setTimeout(120_000)
  await openEditor(page)
  const editorPath = new URL(page.url()).pathname
  await startCopy(page, 'Reload')
  await save(page)
  await page.reload()
  await expect(field(page, 'Name')).toHaveValue('Reload')
  await page.waitForTimeout(2000)
  await page.evaluate(() => history.back())
  await expect.poll(() => new URL(page.url()).pathname).not.toBe(editorPath)
})

/** The editor of a saved English text, left by the menu and come back to by Back: mounted again in the same document. */
async function cameBack(page: Page) {
  await openEditor(page)
  const editorPath = new URL(page.url()).pathname
  await startCopy(page, 'Come back')
  await save(page)
  await page.evaluate(() => { (window as unknown as { sameDocument?: boolean }).sameDocument = true })
  await page.getByRole('link', { name: 'Products', exact: true }).first().click()
  await expect.poll(() => new URL(page.url()).pathname).toBe('/inventory')
  await page.evaluate(() => history.back())
  await expect(field(page, 'Name')).toHaveValue('Come back')
  expect(await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument)).toBe(true)
  return editorPath
}

test('on an editor come back to, Forward asks before typed text is left', async ({ page }) => {
  test.setTimeout(150_000)
  const editorPath = await cameBack(page)
  const asked: string[] = []
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss() })
  await field(page, 'Name').fill('Typed, then Forward')
  await page.evaluate(() => history.forward())
  await expect.poll(() => asked).toEqual([ASKED])
  await page.waitForTimeout(1500)
  expect(new URL(page.url()).pathname).toBe(editorPath)
  await expect(field(page, 'Name')).toHaveValue('Typed, then Forward')
})

test('on an editor come back to, Back asks again after a refused Leave', async ({ page }) => {
  test.setTimeout(150_000)
  const editorPath = await cameBack(page)
  const asked: string[] = []
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss() })
  await field(page, 'Name').fill('Typed, then Back')
  await page.evaluate(() => history.back())
  await expect.poll(() => asked).toEqual([ASKED])
  await page.waitForTimeout(1500)
  await page.evaluate(() => history.back())
  await expect.poll(() => asked).toEqual([ASKED, ASKED])
  await page.waitForTimeout(1500)
  expect(new URL(page.url()).pathname).toBe(editorPath)
  await expect(field(page, 'Name')).toHaveValue('Typed, then Back')
})

test('one press of Back leaves after several saves and changes of language', async ({ page }) => {
  test.setTimeout(150_000)
  await openEditor(page)
  const editorPath = new URL(page.url()).pathname
  const preview = (language: string) => expect(page.frameLocator(`iframe[title="Preview of the ${language} page"]`).locator('body')).toContainText(/\S/)
  await startCopy(page, 'Once')
  await save(page)
  await preview('English')
  await field(page, 'Name').fill('Twice')
  await save(page)
  await preview('English')
  await page.getByRole('tab', { name: /^German/ }).click()
  await startCopy(page, 'Einmal')
  await save(page, 'German')
  await preview('German')
  await page.getByRole('tab', { name: /^English/ }).click()
  await preview('English')
  await page.evaluate(() => history.back())
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).not.toBe(editorPath)
})

test('the link past the navigation is not taken for Back, and asks nothing', async ({ page }) => {
  test.setTimeout(150_000)
  await openEditor(page)
  const editorPath = new URL(page.url()).pathname
  await startCopy(page, 'Skip')
  await save(page)
  const asked: string[] = []
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.accept() })
  const skip = page.getByRole('link', { name: 'Skip to content' })
  await skip.focus()
  await skip.press('Enter')
  await page.waitForTimeout(1500)
  expect(new URL(page.url()).hash).toBe('#main-content')
  await field(page, 'Name').fill('Typed, then past the navigation')
  await skip.focus()
  await skip.press('Enter')
  await page.waitForTimeout(1500)
  expect(asked).toEqual([])
  expect(new URL(page.url()).pathname).toBe(editorPath)
  await expect(field(page, 'Name')).toHaveValue('Typed, then past the navigation')
})

test('what is typed or chosen while an action runs is kept, and a tick without an answer is said as that', async ({ page }) => {
  test.setTimeout(180_000)
  await openEditor(page)
  await startCopy(page, 'While')
  await save(page)
  await page.getByRole('tab', { name: /^German/ }).click()
  await startCopy(page, 'Waehrend')
  await save(page, 'German')
  const changeEnglish = async (name: string) => {
    await page.getByRole('tab', { name: /^English/ }).click()
    await field(page, 'Name').fill(name)
    await save(page)
    await page.getByRole('tab', { name: /^German/ }).click()
  }
  const tick = page.getByRole('checkbox', { name: 'Checked against the English text' })

  // Typed while the tick is being recorded: the next save does not bring the mark back.
  await changeEnglish('While, changed')
  await tick.check()
  await slowActions(page)
  await page.getByRole('button', { name: 'Mark as checked' }).click()
  await field(page, 'Name').fill('Waehrend, mehr')
  await expect(page.getByText('Marked as checked.')).toBeVisible()
  await page.unrouteAll({ behavior: 'wait' })
  await save(page, 'German')
  expect(stored(id(page), 'de', 'stale')).toBe('f')

  // The tick that goes with a save gets no answer: the save is said to be done, and nothing is in conflict.
  await changeEnglish('While, changed again')
  await field(page, 'Name').fill('Waehrend, noch mehr')
  await tick.check()
  let actions = 0
  await page.route('**/*', (route) => (isAction(route.request()) && ++actions > 1 ? route.abort() : route.continue()))
  await page.getByRole('button', { name: 'Save German' }).click()
  await expect(page.getByText('Saved as a draft. The tick got no answer.')).toBeVisible()
  await expect(page.getByText('The stored text has changed')).toHaveCount(0)
  await page.unrouteAll({ behavior: 'wait' })

  // A rule chosen while the save of another runs stays chosen.
  await slowActions(page)
  const rule = page.getByLabel('Rule', { exact: true })
  await rule.selectOption('keep')
  await page.getByRole('button', { name: 'Save the rule' }).click()
  await rule.selectOption('gone')
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible()
  await expect(rule).toHaveValue('gone')
})

test('a language is taken off only as the dialog showed it: a change behind it is shown first', async ({ page }) => {
  test.setTimeout(180_000)
  await openEditor(page)
  await startCopy(page, 'Taken off')
  await save(page)
  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Approved.', { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: /^German/ }).click()
  await startCopy(page, 'Abgenommen')
  await save(page, 'German')
  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Approved.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await page.getByRole('button', { name: 'Publish now' }).click()
  await expect(page.getByText('Published, version 1.')).toBeVisible()

  await page.getByRole('button', { name: 'Take German off the page' }).click()
  const dialog = page.getByRole('dialog', { name: 'Take German off the page?' })
  await expect(dialog.getByText('Nothing else is waiting to be published.')).toBeVisible()
  psql(`update product_copies set name = 'Changed behind the dialog' where "productId" = '${id(page)}' and locale = 'en';`)
  await dialog.getByRole('button', { name: 'Take it off' }).click()
  await expect(dialog.getByRole('alert')).toContainText('has changed since')
  await expect(dialog.getByText('Text: English')).toBeVisible()
  expect(stored(id(page), 'de', 'state')).toBe('APPROVED')
  await dialog.getByRole('button', { name: 'Take it off' }).click()
  await expect(page.getByText(/German was taken off the page/)).toBeVisible()
})

test('a second category chosen while the first is saved is not dropped without a word, and a category text is not closed away', async ({ page }) => {
  test.setTimeout(150_000)
  const [one, two] = [`e2e-a-${uniqueSuffix()}`, `e2e-b-${uniqueSuffix()}`]
  for (const category of [one, two]) psql(`insert into product_categories (id, name, name_normalized, "createdAt", "updatedAt") values ('${category}', '${category}', '${category}', now(), now());`)
  try {
    await openEditor(page)
    await slowActions(page)
    const choose = page.getByLabel('Add a category')
    await choose.selectOption(one)
    // Disabled, or it says so: never a choice that just jumps back.
    if (await choose.isEnabled()) await choose.selectOption(two)
    await expect(page.getByText(`${two} was not added, because the last change was still being saved. It can be chosen again.`)).toBeVisible()
    await page.unrouteAll({ behavior: 'wait' })

    await page.goto('/settings/inventory')
    await page.getByRole('button', { name: `Webshop texts of ${one}` }).click()
    const dialog = page.getByRole('dialog', { name: new RegExp(`Webshop texts of`) })
    const name = dialog.getByRole('textbox', { name: 'Name', exact: true })
    await expect(name).toHaveValue(one)
    await name.fill('Typed')
    await page.keyboard.press('Escape')
    const ask = page.getByRole('dialog', { name: 'Discard what was typed?' })
    await expect(ask).toBeVisible()
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(name).toHaveValue('Typed')
  } finally {
    psql(`delete from product_categories where id in ('${one}', '${two}');`)
  }
})

test('an action that gets no answer leaves the page and what is typed; a tag dialog with typed text asks before it closes', async ({ page }) => {
  test.setTimeout(120_000)
  const category = `e2e-${uniqueSuffix()}`
  psql(`insert into product_categories (id, name, name_normalized, "createdAt", "updatedAt") values ('${category}', '${category}', '${category}', now(), now());`)
  try {
    await openEditor(page)
    await startCopy(page, 'No answer')
    // Every server action fails from here on, as with a session that has ended.
    await page.route('**/*', (route) => (route.request().headers()['next-action'] ? route.abort() : route.continue()))
    await page.getByRole('button', { name: 'Save English' }).click()
    await expect(page.getByText(NO_ANSWER, { exact: true })).toBeVisible()
    await expect(page.getByText(/reload the page/i)).toHaveCount(0)
    await page.getByLabel('Add a category').selectOption(category)
    await expect(page.getByText(/signing in again in another tab/)).toHaveCount(2)
    await expect(field(page, 'Name')).toHaveValue('No answer')
  } finally {
    psql(`delete from product_categories where id = '${category}';`)
  }

  await page.unrouteAll()
  page.once('dialog', (dialog) => void dialog.accept())
  await page.goto('/inventory/tags')
  await page.getByRole('button', { name: 'New tag' }).click()
  await field(page, 'Name (English)').fill('Typed')
  await page.keyboard.press('Escape')
  const ask = page.getByRole('dialog', { name: 'Discard what was typed?' })
  await expect(ask).toBeVisible()
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(field(page, 'Name (English)')).toHaveValue('Typed')
})

test('arriving by a navigation inside the application, the preview still shows', async ({ page }) => {
  test.setTimeout(120_000)
  await openEditor(page)
  const editorPath = new URL(page.url()).pathname
  await startCopy(page, 'Arrived')
  await field(page, 'Long description').click()
  await page.keyboard.type('Shown in the preview.')
  await save(page)
  // From another page, without loading a new document: its policy does not allow a frame.
  await page.goto('/inventory')
  await routerPush(page, editorPath)
  await expect(page.frameLocator('iframe[title="Preview of the English page"]').getByText('Shown in the preview.')).toBeVisible()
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
