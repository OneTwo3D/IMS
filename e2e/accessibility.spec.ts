import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'

// Accessibility smoke (docs/ui-guidelines.md): axe over the main pages, failing on serious and critical violations.
// `known` on each page is the committed baseline of rule ids that already fail on a page. Shrink it as screens are fixed;
// never add to it. A rule not listed here for that page fails the run.
const PAGES: Array<{ name: string; path: string; known?: string[] }> = [
  { name: 'dashboard', path: '/dashboard',
    known: ['label-content-name-mismatch', 'select-name'] },
  { name: 'products', path: '/inventory',
    known: ['label-content-name-mismatch', 'link-in-text-block'] },
  { name: 'sales orders', path: '/sales',
    known: ['label-content-name-mismatch'] },
  { name: 'purchase orders', path: '/purchase-orders',
    known: ['label-content-name-mismatch'] },
  { name: 'integrations', path: '/sync',
    known: ['label-content-name-mismatch'] },
  { name: 'settings', path: '/settings/company',
    known: ['button-name', 'label-content-name-mismatch', 'label', 'select-name'] },
]

for (const page of PAGES) {
  test(`axe: ${page.name} has no serious or critical violations`, async ({ page: p }) => {
    await p.goto(page.path)
    await expect(p.locator('main')).toBeVisible()
    await p.waitForTimeout(1500) // let client components hydrate and fetch before the scan
    const results = await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
    const blocking = results.violations.filter(
      (v) => (v.impact === 'serious' || v.impact === 'critical') && !(page.known ?? []).includes(v.id),
    )
    expect(
      blocking.map((v) => `${v.id} (${v.impact}): ${v.nodes.length} node(s), e.g. ${v.nodes[0]?.target.join(' ')}`),
    ).toEqual([])
  })
}
