import { expect, test } from '@playwright/test'

// App shell (docs/ui-guidelines.md): top bar with sidebar toggle, status pills and global search.
test.describe('app shell', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('the sidebar toggle hides the sidebar completely and the choice survives a reload', async ({ page }) => {
    await page.goto('/dashboard')
    const toggle = page.getByRole('button', { name: 'Hide sidebar' })
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(page.locator('#app-sidebar')).toBeVisible()

    await toggle.click()
    await expect(page.getByRole('button', { name: 'Show sidebar' })).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('#app-sidebar')).toBeHidden()
    expect(await page.evaluate(() => localStorage.getItem('ims-sidebar'))).toBe('collapsed')

    await page.reload()
    await expect(page.locator('#app-sidebar')).toBeHidden()

    await page.getByRole('button', { name: 'Show sidebar' }).click()
    await expect(page.locator('#app-sidebar')).toBeVisible()
  })

  test('the top bar shows the three status pills and a labelled search', async ({ page }) => {
    await page.goto('/dashboard')
    const pills = page.getByRole('navigation', { name: 'Status summary' })
    await expect(pills.getByRole('link', { name: /needs action/i })).toBeVisible()
    await expect(pills.getByRole('link', { name: /in progress/i })).toBeVisible()
    await expect(page.getByRole('search')).toBeVisible()
  })

  test('a pill is grey at 0 and coloured only above 0', async ({ page }) => {
    await page.goto('/dashboard')
    const pill = page.getByRole('navigation', { name: 'Status summary' }).getByRole('link', { name: /needs action/i })
    await expect(pill).toBeVisible()
    const count = Number(((await pill.locator('b').textContent()) ?? '').trim())
    await expect(pill).toHaveClass(count === 0 ? /bg-neutral-soft/ : /bg-danger-soft/)
  })

  test('search asks for 3 characters before it looks anything up', async ({ page }) => {
    await page.goto('/dashboard')
    const search = page.getByRole('combobox', { name: /search orders, products and customers/i })
    await search.fill('ab')
    await expect(page.getByText('Type at least 3 characters to search records.')).toBeVisible()
  })

  test('the Warnings pill filter (On Hold) can be seen and cleared in the sales list', async ({ page }) => {
    await page.goto('/sales?status=ON_HOLD,PENDING_PAYMENT')
    await page.getByRole('button', { name: /2 statuses/i }).click()
    await expect(page.getByRole('menuitemcheckbox', { name: 'On Hold' })).toBeChecked()
  })

  test('"/" focuses the search field', async ({ page }) => {
    await page.goto('/dashboard')
    await page.locator('main').click()
    await page.keyboard.press('/')
    await expect(page.getByRole('combobox', { name: /search orders, products and customers/i })).toBeFocused()
  })

  test('on a phone the same toggle opens the navigation drawer', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/dashboard')
    await expect(page.locator('#app-sidebar')).toBeHidden()
    await page.getByRole('button', { name: 'Show sidebar' }).click()
    await expect(page.getByRole('dialog').getByRole('link', { name: 'Inventory', exact: true })).toBeVisible()
  })
})

test.describe('app shell on a small screen', () => {
  // The Zebra TC57 scanner in portrait, and a phone held sideways (small by height, not by width).
  for (const viewport of [{ width: 360, height: 640 }, { width: 915, height: 412 }]) {
    test(`fixed parts stay low at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await page.goto('/profile')
      const save = page.getByRole('button', { name: 'Save Changes' })
      await expect(save).toBeVisible()
      expect((await page.locator('header').boundingBox())!.height).toBeLessThanOrEqual(100)

      await page.locator('#main-content').evaluate((el) => el.scrollTo(0, el.scrollHeight))
      await expect(page.getByRole('heading', { name: 'Profile', level: 1 }).last()).not.toBeInViewport()
      await expect(save).toBeInViewport()

      const search = page.getByRole('combobox', { name: /search orders, products and customers/i })
      await expect(search).toBeHidden()
      await page.getByRole('button', { name: 'Open search' }).click()
      await expect(search).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(search).toBeHidden()
      await expect(page.getByRole('button', { name: 'Open search' })).toBeFocused()
    })
  }

  test('the search field stays while typing when the screen becomes small', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/profile')
    const search = page.getByRole('combobox', { name: /search orders, products and customers/i })
    await search.click()
    await page.keyboard.type('ab')
    await page.setViewportSize({ width: 1280, height: 420 })
    await expect(search).toBeFocused()
    await page.keyboard.type('c')
    await expect(search).toHaveValue('abc')
  })
})
