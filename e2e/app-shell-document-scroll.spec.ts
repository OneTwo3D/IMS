import { expect, test } from '@playwright/test'

// Regression: an sr-only (position:absolute) element deep inside a long page, such as the hidden file input of the
// order attachments card, used to be positioned against the initial containing block, which stretched the document
// past the viewport so the whole app shell scrolled away and the body background showed below it.
test.describe('app shell document scroll', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('an sr-only input far down a long page does not make the document scroll', async ({ page }) => {
    await page.goto('/dashboard')
    await page.evaluate(() => {
      const main = document.getElementById('main-content')!
      const spacer = document.createElement('div')
      spacer.style.height = '5000px'
      main.appendChild(spacer)
      const input = document.createElement('input')
      input.type = 'file'
      input.id = 'e2e-sr-only-input'
      input.className = 'sr-only'
      input.setAttribute('aria-label', 'e2e hidden file input')
      main.appendChild(input)
    })

    const metrics = () =>
      page.evaluate(() => ({
        scrollHeight: document.scrollingElement!.scrollHeight,
        innerHeight: window.innerHeight,
        scrollY: window.scrollY,
      }))

    const before = await metrics()
    expect(before.scrollHeight).toBeLessThanOrEqual(before.innerHeight)

    await page.locator('#e2e-sr-only-input').focus()
    const after = await metrics()
    expect(after.scrollY).toBe(0)
    expect(after.scrollHeight).toBeLessThanOrEqual(after.innerHeight)
  })
})
