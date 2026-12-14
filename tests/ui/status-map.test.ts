import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STATUS_MAP, TONE_CLASSES, TONE_META, statusSpec, type StatusDomain } from '@/lib/ui/status'

const css = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')

test('every status has a tone, an icon and a plain-language word', () => {
  for (const [domain, statuses] of Object.entries(STATUS_MAP)) {
    for (const [code, spec] of Object.entries(statuses)) {
      assert.ok(TONE_CLASSES[spec.tone], `${domain}.${code}: unknown tone ${spec.tone}`)
      assert.ok(spec.icon, `${domain}.${code}: no icon (colour must never be the only cue)`)
      assert.ok(spec.label.trim().length > 0, `${domain}.${code}: no label`)
      assert.doesNotMatch(spec.label, /_/, `${domain}.${code}: label looks like a raw enum`)
    }
  }
})

test('every tone class resolves to a theme token declared in globals.css', () => {
  const tokens = new Set([...css.matchAll(/--color-([a-z0-9-]+):/g)].map((m) => m[1]))
  for (const [tone, classes] of Object.entries(TONE_CLASSES)) {
    for (const cls of Object.values(classes).flatMap((c) => c.split(' '))) {
      const name = cls.replace(/^(bg|text)-/, '')
      if (name === 'white') continue
      assert.ok(tokens.has(name), `${tone}: ${cls} has no --color-${name} in globals.css`)
    }
  }
})

test('every state tone carries an icon and a default word', () => {
  for (const meta of Object.values(TONE_META)) {
    assert.ok(meta.icon)
    assert.ok(meta.label)
  }
})

test('an unknown status falls back to neutral with a readable label and does not throw', () => {
  const spec = statusSpec('salesOrder' satisfies StatusDomain, 'AWAITING_FOO_BAR')
  assert.equal(spec.tone, 'neutral')
  assert.equal(spec.label, 'Awaiting foo bar')
})

test('the order maps cover every status of the Prisma enums', async () => {
  const { SalesOrderStatus, PurchaseOrderStatus } = await import('@/app/generated/prisma/enums')
  for (const status of Object.values(SalesOrderStatus)) {
    assert.ok(status in STATUS_MAP.salesOrder, `salesOrder map is missing ${status}`)
  }
  for (const status of Object.values(PurchaseOrderStatus)) {
    assert.ok(status in STATUS_MAP.purchaseOrder, `purchaseOrder map is missing ${status}`)
  }
})
