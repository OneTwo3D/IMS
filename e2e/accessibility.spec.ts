import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'

// Accessibility smoke (docs/ui-guidelines.md): axe over the main pages, failing on serious and critical violations.
// `known` (optional, empty today) is where a rule id that already fails on a page would be baselined. Shrink it, never add to it:
// a rule not listed for that page fails the run.
const PAGES: Array<{ name: string; path: string; known?: string[] }> = [
  { name: 'dashboard', path: '/dashboard' },
  { name: 'products', path: '/inventory' },
  { name: 'sales orders', path: '/sales' },
  { name: 'purchase orders', path: '/purchase-orders' },
  { name: 'integrations', path: '/sync' },
  { name: 'settings', path: '/settings/company' },
]

for (const page of PAGES) {
  test(`axe: ${page.name} has no serious or critical violations`, async ({ page: p }) => {
    // Reduced motion: nothing is mid-animation (fade, slide) when the colour contrast is measured.
    await p.emulateMedia({ reducedMotion: 'reduce' })
    await p.goto(page.path)
    await expect(p.locator('main')).toBeVisible()
    // Ready signal instead of a fixed sleep: fonts loaded and no loading skeleton / spinner left on screen.
    await p.evaluate(() => document.fonts.ready)
    await expect(p.locator('[data-slot="skeleton"], .animate-pulse, .animate-spin')).toHaveCount(0)
    const results = await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
    const blocking = results.violations.filter(
      (v) => (v.impact === 'serious' || v.impact === 'critical') && !(page.known ?? []).includes(v.id),
    )
    expect(
      blocking.map((v) => `${v.id} (${v.impact}): ${v.nodes.length} node(s), e.g. ${v.nodes[0]?.target.join(' ')}`),
    ).toEqual([])
  })
}
