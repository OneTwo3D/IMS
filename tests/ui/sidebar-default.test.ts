import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { NARROW_QUERY, SIDEBAR_STORAGE_KEY, sidebarStartsCollapsed } from '../../lib/ui/sidebar-default.ts'

test('a stored choice wins; with none the width decides', () => {
  for (const narrow of [true, false]) {
    assert.equal(sidebarStartsCollapsed('collapsed', narrow), true)
    assert.equal(sidebarStartsCollapsed('expanded', narrow), false)
    assert.equal(sidebarStartsCollapsed(null, narrow), narrow)
  }
})

test('the before-paint script in the root layout decides the same way', () => {
  const script = readFileSync('app/layout.tsx', 'utf8').match(/__html: `(\(function\(\)\{.*\}\)\(\))`/)![1]!
  for (const stored of [null, 'collapsed', 'expanded']) {
    for (const narrow of [true, false]) {
      const attributes = new Map<string, string>()
      runInNewContext(script, {
        localStorage: { getItem: (key: string) => (key === SIDEBAR_STORAGE_KEY ? stored : null) },
        matchMedia: (query: string) => ({ matches: query === NARROW_QUERY && narrow }),
        document: { documentElement: { classList: { toggle() {} }, style: {}, setAttribute: (name: string, value: string) => attributes.set(name, value) } },
      })
      assert.equal(attributes.get('data-sidebar') === 'collapsed', sidebarStartsCollapsed(stored, narrow), `${stored} narrow=${narrow}`)
    }
  }
})
