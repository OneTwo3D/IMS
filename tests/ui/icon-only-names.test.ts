import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanSource, scanTree } from './icon-only-name-scan'

// A button or link that shows only an icon needs an accessible name: say what it does and to which record,
// e.g. aria-label={`Delete warehouse ${w.name}`} (docs/ui-guidelines.md).

// Screens being reworked elsewhere when this check was added. The counts may only shrink.
const LEFT: Record<string, number> = {
  'app/(dashboard)/analytics/inventory-stats/inventory-stats-client.tsx': 1,
  'app/(dashboard)/analytics/product-profitability/product-profitability-client.tsx': 4,
  'app/(dashboard)/analytics/purchase-stats/purchase-stats-client.tsx': 1,
  'app/(dashboard)/analytics/sales-stats/sales-stats-client.tsx': 1,
  'app/(dashboard)/sync/connector-orphan-banner.tsx': 2,
  'app/(dashboard)/sync/xero-client.tsx': 3,
  'components/onboarding/company-step.tsx': 2,
}

test('no icon-only button or link is without an accessible name', () => {
  const found = new Map<string, number[]>()
  for (const f of scanTree(process.cwd(), ['app', 'components'])) {
    found.set(f.file, [...(found.get(f.file) ?? []), f.line])
  }
  const over = [...found].filter(([file, lines]) => lines.length > (LEFT[file] ?? 0))
  assert.deepEqual(over.map(([file, lines]) => `${file}: lines ${lines.join(', ')}`), [])
})

const count = (jsx: string) =>
  scanSource('x.tsx', `import { X, Loader2 } from 'lucide-react'\nexport const A = () => (<div>${jsx}</div>)`).length

test('the scan reports unnamed icon-only controls', () => {
  for (const jsx of [
    '<button><X /></button>',
    '<Button size="icon"><X className="h-3" /></Button>',
    '<Link href="/a"><X aria-hidden="true" /></Link>',
    '<Button>{busy ? <Loader2 /> : <X />}</Button>',
    '<Button>{busy ? <Loader2 /> : \'Add\'}</Button>',
    '<Button>×</Button>',
    '<Link href="/a"><img src="a" alt="" /></Link>',
    '<TooltipTrigger render={<Button />}><X /></TooltipTrigger>',
  ]) assert.equal(count(jsx), 1, jsx)
})

test('the scan accepts named controls and anything that may render words', () => {
  for (const jsx of [
    '<button aria-label="Close"><X /></button>',
    '<button title="Close"><X /></button>',
    '<button><X /> Close</button>',
    '<button><X /><span className="sr-only">Close</span></button>',
    '<button>{label}</button>',
    '<button><Name /></button>',
    '<button {...props}><X /></button>',
    '<Link href="/a"><img src="a" alt={name} /></Link>',
    '<TooltipTrigger render={<Button aria-label="Close" />}><X /></TooltipTrigger>',
  ]) assert.equal(count(jsx), 0, jsx)
})
