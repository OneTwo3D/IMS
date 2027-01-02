import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contrastRatio } from '@/lib/ui/contrast'

// Fails CI when any token pair used together drops under WCAG 2.2 AA (docs/ui-guidelines.md):
//   text 4.5:1, UI components / focus indicator / meaningful graphics 3:1.
// Reads app/globals.css itself, so editing a token without re-checking it cannot pass silently.

const css = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')

function block(selector: ':root' | '.dark'): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`)
  assert.ok(start >= 0, `${selector} block not found in globals.css`)
  const end = css.indexOf('\n}', start)
  const vars: Record<string, string> = {}
  for (const m of css.slice(start, end).matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) vars[m[1]] = m[2].trim()
  return vars
}

const MODES = { light: block(':root'), dark: block('.dark') }

function value(mode: keyof typeof MODES, name: string): string {
  let v = MODES[mode][name]
  assert.ok(v, `${mode}: --${name} is not defined`)
  const alias = /^var\(--([a-z0-9-]+)\)$/.exec(v)
  if (alias) v = value(mode, alias[1])
  return v
}

const TONES = ['danger', 'warning', 'success', 'info', 'neutral'] as const
const CATS = [1, 2, 3, 4, 5, 6, 7, 8] as const
const SURFACES = ['background', 'card', 'muted'] as const

type Pair = { fg: string; bg: string; min: number; why: string }
const pairs: Pair[] = []
const text = (fg: string, bg: string, why: string) => pairs.push({ fg, bg, min: 4.5, why })
const ui = (fg: string, bg: string, why: string) => pairs.push({ fg, bg, min: 3, why })

for (const s of SURFACES) {
  text('foreground', s, 'body text')
  text('muted-foreground', s, 'secondary text')
  text('primary-tint-foreground', s, 'link / brand text')
  text('destructive', s, 'destructive text')
  for (const t of TONES) text(`${t}-ink`, s, `${t} text on a plain surface`)
  for (const n of CATS) text(`cat-${n}-ink`, s, `category ${n} text on a plain surface`)
}
for (const s of ['background', 'card'] as const) {
  ui('border-strong', s, 'control / input border')
  ui('input', s, 'input border')
  ui('ring', s, 'focus indicator')
  ui('primary', s, 'primary button edge')
  // warning-solid (amber) is decorative only: a card accent bar next to text, never an icon or text colour (icons use warning-ink).
  for (const t of TONES.filter((x) => x !== 'warning')) ui(`${t}-solid`, s, `${t} icon / bar / dot`)
  for (const n of CATS) ui(`cat-${n}`, s, `category ${n} swatch / chart series`)
}
text('primary-foreground', 'primary', 'primary button label')
text('primary-foreground', 'primary-hover', 'primary button label, hover/pressed')
ui('primary-hover', 'card', 'primary hover edge')
text('primary-tint-foreground', 'primary-tint', 'active item / selected row text')
text('foreground', 'primary-tint', 'text on selected row')
text('sidebar-foreground', 'sidebar', 'sidebar text')
text('sidebar-foreground', 'sidebar-accent', 'active sidebar item text')
text('muted-foreground', 'sidebar', 'sidebar secondary text')
ui('sidebar-primary', 'sidebar', 'active item bar')
ui('sidebar-primary', 'sidebar-accent', 'active item bar on the tint')
ui('ring', 'sidebar', 'focus indicator in the sidebar')
ui('ring', 'muted', 'focus indicator on a muted surface')
ui('ring', 'primary-tint', 'focus indicator on a selected row')
for (const t of TONES) {
  text(`${t}-ink`, `${t}-soft`, `${t} badge`)
  text(`${t}-solid-fg`, `${t}-solid`, `${t} solid badge / button`)
}
for (const n of CATS) text(`cat-${n}-ink`, `cat-${n}-soft`, `category ${n} badge`)

for (const mode of Object.keys(MODES) as (keyof typeof MODES)[]) {
  test(`design tokens meet WCAG 2.2 AA (${mode})`, () => {
    const failures: string[] = []
    for (const p of pairs) {
      const r = contrastRatio(value(mode, p.fg), value(mode, p.bg))
      if (r < p.min) failures.push(`${mode}: --${p.fg} on --${p.bg} = ${r.toFixed(2)}:1 < ${p.min}:1 (${p.why})`)
    }
    assert.deepEqual(failures, [])
  })
}

test('status tones are pairwise distinct (colour is never the only cue, but it must not collide either)', () => {
  for (const mode of Object.keys(MODES) as (keyof typeof MODES)[]) {
    const seen = new Map<string, string>()
    for (const t of TONES) {
      const key = `${value(mode, `${t}-soft`)}/${value(mode, `${t}-ink`)}`.toLowerCase()
      assert.ok(!seen.has(key), `${mode}: ${t} and ${seen.get(key)} share a colour pair`)
      seen.set(key, t)
    }
  }
})

// The `text-<hue>-500/600` utilities are pointed at inks (app/globals.css), because the palette colours themselves
// are as low as 2:1 on white. The inks are contrast-checked above; this keeps every alias in place.
test('raw 500 and 600 status text colours resolve to a checked ink', () => {
  const inks = new Set(pairs.filter((p) => p.min === 4.5 && (SURFACES as readonly string[]).includes(p.bg)).map((p) => p.fg))
  for (const hue of ['red', 'orange', 'amber', 'yellow', 'green', 'emerald', 'blue', 'purple']) {
    for (const shade of [500, 600]) {
      const m = new RegExp(`--text-color-${hue}-${shade}: var\\(--([a-z0-9-]+)\\);`).exec(css)
      assert.ok(m, `--text-color-${hue}-${shade} is not aliased to a token`)
      assert.ok(inks.has(m[1]), `--text-color-${hue}-${shade} points at --${m[1]}, which is not a checked text colour`)
    }
  }
})

// A darker palette text colour has one value for both themes, so on a theme surface it drops to about 3:1 (amber-700)
// or 2:1 (orange-900) in dark mode. It needs a `dark:` partner or its own light background on the same line.
const UNPAIRED = /(?<![\w:-])text-(red|orange|amber|yellow|green|emerald|blue|indigo|violet|purple|teal|gray|slate)-(700|800|900|950)/
// Screens being reworked elsewhere when this check was added. The counts may only shrink.
const UNPAIRED_LEFT: Record<string, number> = {
  'app/(dashboard)/analytics/reorder/page.tsx': 3,
  'app/(dashboard)/analytics/reorder/reorder-actions-client.tsx': 1,
  'app/(dashboard)/onboarding/onboarding-client.tsx': 2,
  'app/(dashboard)/sync/exceptions/exceptions-client.tsx': 6,
  'app/(dashboard)/sync/xero-client.tsx': 1,
}

test('a dark palette text colour is never used on a theme surface without its dark-mode partner', () => {
  const found: Record<string, number> = {}
  for (const dir of ['app', 'components']) {
    for (const entry of readdirSync(join(process.cwd(), dir), { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(entry) || entry.startsWith('generated')) continue
      const file = `${dir}/${entry}`
      for (const line of readFileSync(join(process.cwd(), file), 'utf8').split('\n')) {
        if (UNPAIRED.test(line) && !/dark:text-|bg-[a-z]+-(50|100)\b/.test(line)) found[file] = (found[file] ?? 0) + 1
      }
    }
  }
  const over = Object.entries(found).filter(([file, n]) => n > (UNPAIRED_LEFT[file] ?? 0))
  assert.deepEqual(over, [])
})

// Decorative, never carries information on its own (exempt by design, listed so the exemption is explicit):
//   --border (hairline dividers between content that has its own text), the left accent bars on KPI cards (the value
//   and label are always in text next to them), and disabled controls (WCAG exempts inactive components).
