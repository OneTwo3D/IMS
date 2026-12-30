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
  await page.getByRole('link', { name: 'Webshop', exact: true }).click()
  await expect(page.getByRole('tablist', { name: 'Language' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: product.name })).toBeVisible()
  await started(page)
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
/** The editor takes nothing until it has started (and, reached from inside the application, has loaded anew). */
const started = (page: Page) => expect(page.locator('#product-editor')).not.toHaveAttribute('inert')
/** A navigation inside the application, as a link of the router makes it. Tried until the page has started. */
async function routerPush(page: Page, path: string) {
  await expect(async () => {
    await page.evaluate((to) => (window as unknown as { next: { router: { push: (to: string) => void } } }).next.router.push(to), path)
    await expect(page.getByRole('tablist', { name: 'Language' })).toBeVisible({ timeout: 10_000 })
  }).toPass({ timeout: 90_000 })
}
/** The router's navigation, and the page loaded anew that the editor asks for on it. */
async function arrive(page: Page, path: string) {
  await routerPush(page, path)
  await started(page)
}
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true })
const toolbar = (page: Page, label: string) => page.getByRole('group', { name: `Formatting of ${label}` })
/** A paragraph style is chosen from a menu, and is applied when it is chosen. */
async function paragraphStyle(page: Page, label: string, name: string) {
  await toolbar(page, label).getByRole('button', { name: /^Paragraph style/ }).click()
  await page.getByRole('menuitem', { name }).click()
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(field(page, label)).toBeFocused()
  await expect(toolbar(page, label).getByRole('button', { name: `Paragraph style: ${name}` })).toBeVisible()
}

/** Nothing is fading or sliding any more: a scan of a dialog half faded in reads colours it does not have. */
const settled = (page: Page) => expect.poll(() => page.evaluate('document.getAnimations().length')).toBe(0)

/** The button of the publish box, not the heading that opens and closes the box. */
const publishButton = (page: Page) => page.locator('#box-publish-content').getByRole('button', { name: 'Publish', exact: true })
/** A tab of the box "Product data". */
const dataTab = (page: Page, name: string) => page.getByRole('tab', { name: new RegExp(`^${name}`) }).click()
/** The preview is a dialog of its own: opened, looked at, closed. */
async function preview(page: Page, language: string, text: string | RegExp) {
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(page.frameLocator(`iframe[title="Preview of the ${language} page"]`).locator('body')).toContainText(text)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

/** Publishing shows what goes out and asks first. */
async function publish(page: Page) {
  await publishButton(page).click()
  const dialog = page.getByRole('dialog', { name: 'Publish this product?' })
  await expect(dialog.getByText('English: new on the page')).toBeVisible()
  await expect(dialog.getByText('German: stays out, there is no text')).toBeVisible()
  await dialog.getByRole('button', { name: 'Publish now' }).click()
}

async function save(page: Page, language = 'English') {
  await page.getByRole('button', { name: `Save draft (${language})` }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
}

async function startCopy(page: Page, name: string) {
  await field(page, 'Name').fill(name)
  await field(page, 'Address (slug)').fill(`e2e-${uniqueSuffix()}`)
}

/** Holds back every request of a kind until the returned function is called. */
async function hold(page: Page, held: (request: Request) => boolean) {
  let release = () => {}
  const released = new Promise<void>((done) => { release = done })
  await page.route('**/*', async (route) => {
    if (held(route.request())) await released
    await route.continue()
  })
  return release
}
/** Typed the way a person does it, wherever the click lands; what the field then shows. */
async function typeInto(page: Page, label: string, text: string) {
  await field(page, label).click({ force: true })
  await page.keyboard.type(text)
  return field(page, label).inputValue()
}

test('nothing is taken into a field before the page has started, so nothing typed is thrown away', async ({ page }) => {
  test.setTimeout(180_000)
  const product = await createInventoryProduct(page, { type: 'SIMPLE' })
  await openInventoryProduct(page, product.sku)
  const editorPath = `${new URL(page.url()).pathname}/editor`
  // The page as the server sends it, on a slow connection: seen, and its scripts not yet there.
  const release = await hold(page, (request) => request.resourceType() === 'script')
  await page.goto(editorPath, { waitUntil: 'commit' })
  const shown = await typeInto(page, 'Name', 'Typed early')
  release()
  await started(page)
  await field(page, 'Address (slug)').fill('typed-after')
  // What the field showed is what it still shows once another field is typed in.
  await expect(field(page, 'Name')).toHaveValue(shown)
  expect(shown).toBe('')
  await field(page, 'Name').fill('Typed once started')
  await expect(field(page, 'Name')).toHaveValue('Typed once started')
})

test('reached by a navigation inside the application, nothing is taken into a field of the page that is about to be loaded anew', async ({ page }) => {
  test.setTimeout(180_000)
  const product = await createInventoryProduct(page, { type: 'SIMPLE' })
  await openInventoryProduct(page, product.sku)
  const editorPath = `${new URL(page.url()).pathname}/editor`
  await page.waitForLoadState('load')
  // The editor is drawn in the old document before the new one arrives, and a person can type there (the browser under test cannot be acted on meanwhile): looked at as it is drawn.
  await page.evaluate(`new MutationObserver((changes, observer) => {
    const name = document.querySelector('[role=tabpanel] input')
    if (!name) return
    observer.disconnect()
    sessionStorage.setItem('editor-as-drawn', name.closest('[inert]') ? 'takes nothing' : 'takes typing')
  }).observe(document.body, { childList: true, subtree: true })`)
  const loaded = page.waitForEvent('load')
  await routerPush(page, editorPath)
  await loaded
  await started(page)
  expect(await page.evaluate(() => sessionStorage.getItem('editor-as-drawn'))).toBe('takes nothing')
  expect(await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type)).toBe('reload')
})

test('write, save, approve and publish; then a translation goes out of date when the English text changes', async ({ page }) => {
  test.setTimeout(180_000)
  await openEditor(page)
  await startCopy(page, 'Brass nozzle')
  await field(page, 'Product description').click()
  await page.keyboard.type('A hard wearing nozzle.')
  await page.getByRole('button', { name: 'Save draft (English)' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  await expect(page.getByText('Not published', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Approved.', { exact: true })).toBeVisible()
  await publish(page)
  await expect(page.getByText('Published, version 1.')).toBeVisible()
  // The saved text is in the preview frame.
  await preview(page, 'English', 'A hard wearing nozzle.')

  await page.getByRole('tab', { name: /^German/ }).click()
  await startCopy(page, 'Messingdüse')
  await page.getByRole('button', { name: 'Save draft (German)' }).click()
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
  await page.getByRole('button', { name: 'Save draft (English)' }).click()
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
  const long = toolbar(page, 'Product description')
  await field(page, 'Product description').click()
  await paragraphStyle(page, 'Product description', 'Heading 2')
  await page.keyboard.type('Title')
  await page.keyboard.press('Enter')
  await paragraphStyle(page, 'Product description', 'Paragraph')
  await page.keyboard.type('Body')
  await page.keyboard.press('Enter')
  await page.keyboard.type('one')
  await long.getByRole('button', { name: 'Bulleted list' }).click()
  await page.keyboard.type('X')
  await save(page)
  expect(stored(id(page), 'en', 'description')).toBe('<h2>Title</h2><p>Body</p><ul><li>oneX</li></ul>')

  await field(page, 'Product short description').click()
  await page.keyboard.press('ControlOrMeta+u')
  await page.keyboard.type('under')
  await expect(page.getByText('Not kept when saved: underline.')).toBeVisible()
  // Saving keeps the focus on the button it was pressed on.
  await page.getByRole('button', { name: 'Save draft (English)' }).press('Enter')
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save draft (English)' })).toBeFocused()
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
  await started(page)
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
  await arrive(page, editorPath)
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss() })
  await field(page, 'Name').fill('Arrived and typed')
  await page.evaluate(() => history.back())
  await expect.poll(() => asked).toEqual([ASKED])
  await expect(field(page, 'Name')).toHaveValue('Arrived and typed')
  expect(new URL(page.url()).pathname).toBe(editorPath)

  // Opened in a tab of its own, as from a link: there is nothing to go back to, so an accepted Leave goes nowhere.
  const [tab] = await Promise.all([context.waitForEvent('page'), page.evaluate((to) => { window.open(to, '_blank', 'noopener') }, editorPath)])
  await expect(field(tab, 'Name')).toBeVisible()
  await started(tab)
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
  await started(page)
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
  await startCopy(page, 'Once')
  await save(page)
  await preview(page, 'English', /\S/)
  await field(page, 'Name').fill('Twice')
  await save(page)
  await preview(page, 'English', /\S/)
  await page.getByRole('tab', { name: /^German/ }).click()
  await startCopy(page, 'Einmal')
  await save(page, 'German')
  await preview(page, 'German', /\S/)
  await page.getByRole('tab', { name: /^English/ }).click()
  await preview(page, 'English', /\S/)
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
  // The focus goes to the content and the address stays: no entry in the history that Back would have to pass.
  await expect(page.locator('#main-content')).toBeFocused()
  expect(new URL(page.url()).hash).toBe('')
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
  await page.getByRole('button', { name: 'Save draft (German)' }).click()
  await expect(page.getByText('Saved as a draft. The tick got no answer.')).toBeVisible()
  await expect(page.getByText('The stored text has changed')).toHaveCount(0)
  await page.unrouteAll({ behavior: 'wait' })

  // A rule chosen while the save of another runs stays chosen.
  await slowActions(page)
  await dataTab(page, 'When discontinued')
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
  await publishButton(page).click()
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
    // Clicked, not checked: the box stays as the server has it until the save is through.
    await page.getByRole('checkbox', { name: one }).click()
    // It says so: never a tick that just jumps back.
    await page.getByRole('checkbox', { name: two }).click()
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
    await page.getByRole('button', { name: 'Save draft (English)' }).click()
    await expect(page.getByText(NO_ANSWER, { exact: true })).toBeVisible()
    await expect(page.getByText(/reload the page/i)).toHaveCount(0)
    await page.getByRole('checkbox', { name: category }).click()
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
  await field(page, 'Product description').click()
  await page.keyboard.type('Shown in the preview.')
  await save(page)
  // From another page, without loading a new document: its policy does not allow a frame.
  await page.goto('/inventory')
  // The editor loads itself anew on such an arrival, and only a new document fires `load`: the dialog is opened once it has.
  const reloaded = page.waitForEvent('load', { timeout: 90_000 })
  await routerPush(page, editorPath)
  await reloaded
  await started(page)
  await expect(page.getByRole('tablist', { name: 'Language' })).toBeVisible()
  await preview(page, 'English', 'Shown in the preview.')
})

test('tables and shortcodes are shown as blocks and come back unchanged from a save', async ({ page }) => {
  test.setTimeout(120_000)
  await openEditor(page)
  await startCopy(page, 'Blocks')
  const long = toolbar(page, 'Product description')
  await long.getByRole('button', { name: 'Source' }).click()
  await field(page, 'Product description, source text').fill('<p>Before</p><table><tbody><tr><td>cell</td></tr></tbody></table><p>[gswpts_table id=&quot;3&quot;]</p><p>After</p>')
  await long.getByRole('button', { name: 'Source' }).click()
  // The shortcode stays a kept block; the table is edited in its cells.
  await expect(page.getByText('kept as it is, changed only in the source view')).toHaveCount(1)
  await expect(field(page, 'Table 1, row 1, column 1')).toHaveText('cell')
  await page.getByRole('button', { name: 'Save draft (English)' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  const first = stored(id(page), 'en', 'description')
  expect(first).toContain('<table>')
  expect(first).toContain('[gswpts_table id=')

  // Opening and saving something else leaves the text exactly as it was.
  await page.reload()
  await started(page)
  await field(page, 'Name').fill('Blocks, renamed')
  await page.getByRole('button', { name: 'Save draft (English)' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  expect(stored(id(page), 'en', 'description')).toBe(first)

  // Typing beside the blocks keeps them.
  await field(page, 'Product description, part 1').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' the table')
  await page.getByRole('button', { name: 'Save draft (English)' }).click()
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  expect(stored(id(page), 'en', 'description')).toBe(first.replace('Before', 'Before the table'))
})

test('the text field, the language tabs and the order of rows work from the keyboard', async ({ page }) => {
  test.setTimeout(120_000)
  await openEditor(page)
  await startCopy(page, 'Keyboard')

  await field(page, 'Product short description').focus()
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.type('Bold words')
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByLabel('Link address').fill('https://example.test/a')
  await page.keyboard.press('Enter')

  await page.getByRole('tab', { name: 'Specifications' }).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Add a row' }).press('Enter')
  await page.getByRole('button', { name: 'Add a row' }).press('Enter')
  await field(page, 'Label of row 1').fill('Thread')
  await field(page, 'Value of row 1').fill('M6')
  await field(page, 'Label of row 2').fill('Size')
  await field(page, 'Value of row 2').fill('0.4 mm')
  await page.getByRole('button', { name: 'Move row 2 up' }).press('Enter')
  await expect(field(page, 'Label of row 1')).toHaveValue('Size')
  await page.getByRole('button', { name: 'Save draft (English)' }).press('Enter')
  await expect(page.getByText('Saved as a draft.')).toBeVisible()
  expect(stored(id(page), 'en', '"shortDescription"')).toMatch(/<(strong|b)>Bold words/)
  expect(stored(id(page), 'en', 'specs')).toMatch(/Size.*Thread/)

  await page.getByRole('tab', { name: /^English/ }).focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('tab', { name: /^German/ })).toHaveAttribute('aria-selected', 'true')
})

test('boxes close and stay closed, say what they hold, and the tabs of the product data work from the keyboard', async ({ page }) => {
  test.setTimeout(150_000)
  await openEditor(page)
  const heading = page.locator('#box-description-title')
  await startCopy(page, 'Boxes')
  await field(page, 'Product description').click()
  await page.keyboard.type('Typed and not saved.')
  await heading.focus()
  await page.keyboard.press('Enter')
  await expect(heading).toHaveAttribute('aria-expanded', 'false')
  await expect(heading).toContainText('not saved')
  await save(page)
  await expect(heading).not.toContainText('not saved')
  await page.reload()
  await started(page)
  await expect(field(page, 'Name')).toHaveValue('Boxes')
  await expect(heading).toHaveAttribute('aria-expanded', 'false')
  await heading.click()
  await expect(field(page, 'Product description')).toContainText('Typed and not saved.')

  await page.getByRole('tab', { name: 'From the product tab' }).focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('tab', { name: /^Search engines/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('group', { name: 'Preview in Google' })).toContainText('Boxes')
  // Narrow: the tabs stand above the panel, and everything is one column with publishing first.
  await page.setViewportSize({ width: 390, height: 800 })
  const top = async (selector: string) => (await page.locator(selector).boundingBox())!.y
  expect(await top('#box-publish-title')).toBeLessThan(await top('#copy-name'))
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

/** A picture of one colour, so that no two are the same file. */
async function addPicture(page: Page, label: string, name: string, colour: string) {
  const data = await page.evaluate((fill) => {
    const canvas = document.createElement('canvas')
    canvas.width = 40
    canvas.height = 40
    const context = canvas.getContext('2d')!
    context.fillStyle = fill
    context.fillRect(0, 0, 40, 40)
    return canvas.toDataURL('image/png').split(',')[1]!
  }, colour)
  await page.getByLabel(label, { exact: true }).setInputFiles({ name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') })
  await expect(page.getByText('Added.', { exact: true })).toBeVisible()
}

test('pictures are added, moved by keys and by dragging, given an alt text, made the main one and deleted', async ({ page }) => {
  test.setTimeout(180_000)
  await openEditor(page)
  // The stored file name is made from the address: a long one must not break the layout.
  await field(page, 'Name').fill('Pictured')
  await field(page, 'Address (slug)').fill(`e2e-${'a-very-long-file-name-'.repeat(5)}${uniqueSuffix()}`)
  await save(page)
  await addPicture(page, 'Add the product picture', 'red.png', '#c00000')
  await addPicture(page, 'Add a picture', 'green.png', '#00a000')
  await addPicture(page, 'Add a picture', 'blue.png', '#0000c0')
  await addPicture(page, 'Add a picture', 'yellow.png', '#c0c000')
  // The files are numbered in the order they were added.
  const order = () => psql(`select string_agg(substring("storageKey" from '_([0-9]+)[.][a-z]+$')::int::text, '' order by position) from product_media where "productId" = '${id(page)}' and kind = 'image';`)
  const thumb = (file: number) => page.locator('#box-gallery-content').getByRole('button', { name: new RegExp(`^Picture \\d of 4, .*_0*${file}[.]`) })
  await expect.poll(order).toBe('1234')

  // The first move is held: nothing is announced before its answer, and what is pressed meanwhile is said and not sent.
  let release = () => {}
  const answered = new Promise<void>((done) => { release = done })
  let sent = 0
  await page.route('**/*', async (route) => {
    if (isAction(route.request())) { sent++; await answered }
    await route.continue()
  })
  const announced = page.getByText(/moved to position/)
  await thumb(3).focus()
  await page.keyboard.press('Alt+ArrowLeft')
  await expect.poll(() => sent).toBe(1)
  await thumb(4).focus()
  await page.keyboard.press('Alt+ArrowLeft')
  await expect(page.getByRole('status').filter({ hasText: 'was not moved, because the last change was still being saved' })).toBeVisible()
  await page.getByRole('switch', { name: 'Shown in shop lists' }).click()
  await expect(page.getByRole('status').filter({ hasText: /still being saved/ })).toHaveCount(2)
  await expect(announced).toHaveCount(0)
  expect(sent).toBe(1)
  release()
  await expect(announced).toHaveCount(1)
  await page.unrouteAll({ behavior: 'wait' })
  await expect.poll(order).toBe('1324')
  await expect(thumb(3)).toBeFocused()
  // Nothing else is moved while the last move is being saved.
  await expect(page.getByLabel('Add a picture', { exact: true })).toBeEnabled()
  await thumb(4).dragTo(thumb(3))
  await expect.poll(order).toBe('1432')

  await thumb(3).click()
  const dialog = page.getByRole('dialog', { name: 'Picture 3 of 4' })
  await dialog.getByLabel('Alt text (English)').fill('A blue square')
  // An action that gets no answer is said in the dialog, where the person is.
  await page.route('**/*', (route) => (isAction(route.request()) ? route.abort() : route.continue()))
  await dialog.getByRole('button', { name: 'Save alt text' }).click()
  await expect(dialog.getByRole('alert').filter({ hasText: NO_ANSWER })).toBeVisible()
  await expect(dialog.getByLabel('Alt text (English)')).toHaveValue('A blue square')
  await page.unrouteAll()
  await dialog.getByRole('button', { name: 'Save alt text' }).click()
  await expect(dialog.getByRole('status')).toHaveText('Saved.')
  await expect.poll(() => psql(`select alt->>'en' from product_media where "productId" = '${id(page)}' and "storageKey" ~ '_0*3[.]';`)).toBe('A blue square')
  await dialog.getByRole('button', { name: 'Make main picture' }).click()
  await expect.poll(order).toBe('3142')
  await page.keyboard.press('Escape')

  await thumb(4).click()
  const open = page.getByRole('dialog', { name: 'Picture 3 of 4' })
  expect(await open.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await settled(page)
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(results.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical').map((violation) => violation.id)).toEqual([])
  await open.getByRole('button', { name: 'Delete picture' }).click()
  await page.getByRole('button', { name: 'Remove picture' }).click()
  await expect.poll(order).toBe('312')
})

test('a table and a picture put in from the toolbar are the same saved, reloaded, previewed and published', async ({ page }) => {
  test.setTimeout(180_000)
  await openEditor(page)
  await startCopy(page, 'Table and picture')
  await save(page)
  await addPicture(page, 'Add the product picture', 'red.png', '#c00000')
  await addPicture(page, 'Add a picture', 'plain.png', '#0000c0')
  await page.getByRole('button', { name: 'Alt text', exact: true }).click()
  const details = page.getByRole('dialog', { name: 'Picture 1 of 2' })
  await details.getByLabel('Alt text (English)').fill('A "red" square & more')
  await details.getByRole('button', { name: 'Save alt text' }).click()
  await expect(details.getByRole('status')).toHaveText('Saved.')
  await page.keyboard.press('Escape')

  const long = toolbar(page, 'Product description')
  await field(page, 'Product description').click()
  await page.keyboard.type('Intro')
  // By the keyboard alone: the button, the cells by Tab, the row and column buttons.
  await long.getByRole('button', { name: 'Insert table' }).press('Enter')
  const cell = (row: number, column: number) => field(page, `Table 1, row ${row}, column ${column}`)
  await expect(cell(1, 1)).toBeFocused()
  await page.keyboard.type('Temp')
  await page.keyboard.press('Tab')
  await page.keyboard.type('Value')
  await page.keyboard.press('Tab')
  await page.keyboard.type('Bed')
  await page.keyboard.press('Tab')
  await page.keyboard.type('60')
  const tableButton = (name: string) => page.getByRole('button', { name: `${name}, Table 1` })
  await tableButton('Add row').press('Enter')
  await expect(cell(3, 2)).toBeFocused()
  await page.keyboard.type('gone')
  await tableButton('Add column').press('Enter')
  await expect(cell(3, 3)).toBeFocused()
  const question = (title: string) => page.getByRole('dialog', { name: title })
  // An empty column goes without a question.
  await tableButton('Remove column').press('Enter')
  await expect(cell(1, 3)).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // A row that holds something is asked about, by its number: cancel keeps the text, confirm removes it.
  await tableButton('Remove row').press('Enter')
  await question('Remove row 3 of table 1?').getByRole('button', { name: 'Cancel' }).click()
  await expect(cell(3, 2)).toHaveText('gone')
  await tableButton('Remove row').press('Enter')
  await question('Remove row 3 of table 1?').getByRole('button', { name: 'Remove the row' }).click()
  await expect(cell(3, 1)).toHaveCount(0)
  await expect(cell(2, 2)).toHaveText('60')

  await field(page, 'Product description, part 1').click()
  await page.keyboard.press('End')
  await long.getByRole('button', { name: 'Insert picture' }).press('Enter')
  const chooser = page.getByRole('dialog', { name: 'Insert a picture' })
  const scan = async () => (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze())
    .violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical').map((violation) => violation.id)
  await expect(chooser).toBeVisible()
  await settled(page)
  expect(await scan()).toEqual([])
  await expect(chooser.getByText('goes into the text without one, and an alt text given later does not reach pictures already in a text')).toBeVisible()
  await chooser.getByRole('button', { name: /square & more/ }).click()
  await expect(page.getByText('Picture in the text', { exact: true })).toBeVisible()
  // The dialog is still fading out when the picture is already in the text.
  await expect(chooser).toHaveCount(0)
  await settled(page)
  expect(await scan()).toEqual([])
  await save(page)

  const written = stored(id(page), 'en', 'description')
  expect(written).toMatch(/^<p>Intro<\/p><p><img src="https:\/\/[^"]+-?\.(webp|png)" alt="A &quot;red&quot; square &amp; more"><\/p><table><tbody><tr><th>Temp<\/th><th>Value<\/th><\/tr><tr><td>Bed<\/td><td>60<\/td><\/tr><\/tbody><\/table>$/)
  await page.reload()
  await started(page)
  await expect(cell(2, 2)).toHaveText('60')
  await field(page, 'Name').fill('Table and picture, renamed')
  await save(page)
  expect(stored(id(page), 'en', 'description')).toBe(written)
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  const body = page.frameLocator('iframe[title="Preview of the English page"]')
  await expect(body.locator('table td').nth(1)).toHaveText('60')
  await expect(body.locator('img[alt=\'A "red" square & more\']').last()).toHaveAttribute('src', /^https:\/\//)
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText('Approved.', { exact: true })).toBeVisible()
  // The question before the picture is deleted names the language whose description shows it.
  await page.locator('#box-picture-content').getByRole('button', { name: 'Alt text', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete picture' }).click()
  await expect(page.getByText('A description of this product shows the picture (English).')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await publishButton(page).click()
  await page.getByRole('button', { name: 'Publish now' }).click()
  await expect(page.getByText('Published, version 1.')).toBeVisible()
  expect(psql(`select snapshot->'locales'->'en'->>'description' from product_publications where "productId" = '${id(page)}' order by version desc limit 1;`)).toBe(written)

  await tableButton('Delete table').click()
  await page.getByRole('button', { name: 'Delete the table' }).click()
  await expect(page.getByRole('group', { name: 'Table 1' })).toHaveCount(0)
})

test('tags, brand and an attribute are saved from the tab, and a product kept out of the shop lists is said to be so', async ({ page }) => {
  test.setTimeout(180_000)
  const suffix = uniqueSuffix()
  const [tag, brand, attribute] = [`e2e-tag-${suffix}`, `e2e-brand-${suffix}`, `e2e-volt-${suffix}`]
  psql(`insert into product_tags (id, name, name_normalized, copy, "createdAt", "updatedAt") values ('${tag}', '${tag}', '${tag}', '{}', now(), now());`)
  psql(`insert into brands (id, name, name_normalized, copy, "createdAt", "updatedAt") values ('${brand}', '${brand}', '${brand}', '{}', now(), now());`)
  psql(`insert into product_attributes (id, code, label, type, unit, position, "createdAt", "updatedAt") values ('${attribute}', '${attribute}', '{"en":"${attribute}"}', 'number', 'V', 0, now(), now());`)
  try {
    const product = await openEditor(page)
    await page.locator('#box-tags-title').click()
    await page.getByRole('checkbox', { name: tag }).click()
    await expect(page.getByText(`${tag} added.`)).toBeVisible()
    await page.locator('#box-brand-title').click()
    await page.locator('#box-brand-content').getByRole('button', { name: brand }).click()
    await expect(page.getByText(`${brand} set as the brand.`)).toBeVisible()
    await dataTab(page, 'Attributes')
    await page.getByLabel('Add an attribute').selectOption(attribute)
    await page.getByRole('textbox', { name: `${attribute} (V)` }).fill('24')
    await page.getByRole('button', { name: `Save ${attribute}` }).click()
    await expect.poll(() => psql(`select number::float from product_attribute_assignments where "productId" = '${id(page)}';`)).toBe('24')

    await startCopy(page, 'Unlisted')
    await save(page)
    await page.getByRole('button', { name: 'Approve', exact: true }).click()
    await expect(page.getByText('Approved.', { exact: true })).toBeVisible()
    await page.getByRole('switch', { name: 'Shown in shop lists' }).click()
    await expect(page.getByText(/Kept out of shop lists/)).toBeVisible()
    await publishButton(page).click()
    await page.getByRole('button', { name: 'Publish now' }).click()
    await expect(page.getByText('Published, version 1.')).toBeVisible()
    await page.goto(`/inventory?search=${encodeURIComponent(product.sku)}`)
    await expect(page.getByRole('row', { name: new RegExp(product.sku) }).getByText('Published, not in lists')).toBeVisible()
  } finally {
    psql(`delete from product_attribute_assignments where "attributeId" = '${attribute}'; delete from product_tag_links where "tagId" = '${tag}'; update products set "brandId" = null where "brandId" = '${brand}';`)
    psql(`delete from product_attributes where id = '${attribute}';`)
    psql(`delete from product_tags where id = '${tag}';`)
    psql(`delete from brands where id = '${brand}';`)
  }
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
  await axe('editor, both columns')
  for (const tab of ['Search engines', 'Specifications', 'Attributes', 'Downloads', 'When discontinued']) {
    await dataTab(page, tab)
    await axe(`editor, ${tab}`)
  }
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await axe('preview dialog')
  await page.keyboard.press('Escape')
  for (const box of ['languages', 'publish', 'picture', 'gallery', 'categories', 'description', 'data', 'short']) await page.locator(`#box-${box}-title`).click()
  await expect(page.locator('#box-publish-title')).toHaveAttribute('aria-expanded', 'false')
  await axe('collapsed boxes')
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
  await expect(page.getByRole('link', { name: 'Webshop', exact: true })).toHaveCount(0)
  for (const address of [`${path}/editor`, '/inventory/tags']) {
    await page.goto(address)
    await expect(page.getByText(/not found|could not be found/i).first()).toBeVisible()
  }
})
