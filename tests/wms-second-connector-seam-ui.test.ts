/**
 * THE SECOND-CONNECTOR SEAM, DRIVEN THROUGH THE REAL UI (PR #680 (WMS connector removal) round 6, Codex HIGH 1).
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM tests/wms-second-connector-seam-production.test.ts. That
 * file proves the two UI FACADES dispatch to whichever connector is active and hand back a DTO
 * keyed by it. Codex's round-5 finding was that the facades are not where production decides what
 * an operator sees: `app/(dashboard)/sync/wms-sync-panel.tsx` read the DTO, matched one id, and
 * rendered `null` for every other — underneath a header naming the connector and beside a card
 * reading CONFIGURED. A second connector got a blank configuration screen that looks like a
 * working one. The onboarding step had the same shape, under an enable switch that was ON.
 *
 * That is the fourth consecutive round in which a seam proved a property ONE LAYER SHORT of where
 * production decides. So this file starts at the facade and ends at the MARKUP: it registers
 * `acme-wms`, makes it the active connector, calls the REAL server actions, and feeds their real
 * output into the REAL components. The assertions are about what an operator reads.
 *
 * WHAT IS MOCKED, AND WHY THAT IS NOT CHEATING. The registry's contents and which plugin is
 * enabled — the one thing a second connector's existence changes — plus the session, and the two
 * Mintsoft modules the connector-specific arms import statically (they are never rendered here;
 * stubbing them keeps a routing bug from reaching real server actions instead of failing an
 * assertion). The components, the facades and the panel registry are the shipped code, unmodified.
 */
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import {
  ACME_WMS_ID,
  ACME_WMS_LABEL,
  AcmeWmsConnector,
  makeAcmeWarehouse,
} from './helpers/fictitious-wms-connector.ts'
import { mountClientComponent } from './fixtures/render-client-component.ts'
import {
  SEAM_WMS_CONNECTOR_IDS,
  makeSeamRegistry,
  seamRegistryExports,
  seamWmsTypesExports,
} from './helpers/fictitious-wms-connector.ts'
import * as realTypes from '../lib/connectors/wms/types.ts'
import * as realPlugins from '../lib/integration-plugins.ts'
// Statically, and deliberately with the SHIPPED id list: see `pluginStateWithAcme`.
import { buildIntegrationPluginState, type IntegrationPluginState } from '../lib/integration-plugin-keys.ts'
import type { WmsConnectorHooks } from '../lib/connectors/wms/connector-hooks.ts'
import type { WmsConnectorId } from '../lib/connectors/wms/types.ts'
// Type-only, so neither module is loaded before the mocks below are installed.
import type { WmsConnectorPanel } from '../app/(dashboard)/sync/wms-sync-panel.tsx'
import type { WmsConnectorConnectionForm } from '../components/onboarding/wms-onboarding-connection.tsx'

/** What Acme's /sync panel and onboarding form hand back. Opaque to the generic facades by design. */
const ACME_PANEL = { warehouses: ['ACME-WH-1'], lastSyncAt: null }
const ACME_FORM = { endpoint: 'https://acme.example/api', account: 'acme-ops' }

const acmeHooks: WmsConnectorHooks = {
  syncDashboard: async () => ({ getDashboardData: async () => ({ panel: ACME_PANEL }) }),
  onboarding: async () => ({ getConnectionData: async () => ({ form: ACME_FORM }) }),
}

/**
 * The fictitious warehouse the facades read `isConfigured()` from (round 8, Codex HIGH 1).
 *
 * The REAL connector fixture, not a `{ isConfigured: async () => true }` stand-in: `configured` is
 * now sourced from the connector contract, so a stand-in would be the test supplying the value
 * production derives — this branch's recurring defect, in the one place it is being fixed.
 */
const acmeWarehouse = makeAcmeWarehouse()
const acmeConnector = new AcmeWmsConnector(acmeWarehouse)

let hooks: Record<string, WmsConnectorHooks> = { [ACME_WMS_ID]: acmeHooks }
let pluginState: Record<string, boolean> = { [ACME_WMS_ID]: true }

/**
 * THE ID LIST AND THE REGISTRY ARE ONE FIXTURE (round 12, Codex HIGH 1).
 *
 * This file used to widen `WMS_CONNECTOR_IDS` inline and, separately, hand-write the three registry
 * lookups (`getWmsConnectorHooks`, `findWmsConnectorLabel`, `findWmsConnector`) as one-liners over
 * ad-hoc maps. Both halves could drift from what production derives, and one of them did: a
 * registered id with no definition is a state production forbids and this fixture could hold.
 * `SEAM_WMS_CONNECTOR_IDS` now feeds the types mock AND the registry, which is assembled by the
 * shipped derivation, and the registry mock re-binds the DEFAULT SOURCE of the real lookups rather
 * than replacing them — including the real CONTAINED `isWmsConnectorConfigured` (round 10, HIGH 2),
 * whose try/catch is not exercised here because `AcmeWmsConnector.isConfigured()` cannot throw (the
 * throwing-predicate cases are in tests/wms-second-connector-seam-production.test.ts and
 * tests/wms-configured-predicate-containment.test.ts).
 *
 * `makeSeamRegistry` types each entry to its own key, so a factory returning the other connector does not compile.
 *
 * A THUNK, because several cases re-register Acme with different hooks mid-file.
 */
const seamRegistry = () => makeSeamRegistry(acmeWarehouse, {
  hooks: hooks[ACME_WMS_ID],
  create: () => acmeConnector,
})

mock.module('next/navigation', {
  namedExports: {
    useRouter: () => ({ push: () => {}, refresh: () => {} }),
    useSearchParams: () => new URLSearchParams(),
    usePathname: () => '/sync',
    redirect: () => {},
  },
})
mock.module('@/lib/connectors/wms/types', { namedExports: seamWmsTypesExports(realTypes) })
mock.module('@/lib/integration-plugins', {
  namedExports: { ...realPlugins, getIntegrationPluginState: async () => pluginState },
})
mock.module('@/lib/connectors/wms/registry', { namedExports: seamRegistryExports(seamRegistry) })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ id: 'u1', role: 'ADMIN' }),
    requireAuth: async () => ({ id: 'u1', role: 'ADMIN' }),
    getCurrentUser: async () => ({ id: 'u1', role: 'ADMIN' }),
  },
})
// The connector-specific arms this file never renders. Stubbed so a routing bug fails an assertion
// here instead of reaching the real Mintsoft server actions (and the database behind them).
mock.module('@/app/(dashboard)/sync/mintsoft-client', {
  namedExports: { MintsoftClient: function MintsoftClient() { return null } },
})
mock.module('@/app/actions/mintsoft-sync', {
  namedExports: { saveMintsoftConnectionSettings: async () => ({ success: true }) },
})

/**
 * The visible text of a render.
 *
 * Read off the MARKUP, not off the element tree: the unsupported states are function components,
 * and `textOf` walks props and so stops at a component boundary — it would report only the header
 * and quietly agree that the body is empty, which is the exact failure this file exists to catch.
 */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

const noop = () => {}
const withStepUp = async <T,>(run: () => Promise<T>): Promise<T> => run()

// ---------------------------------------------------------------------------------------------
// THE /sync PANEL
// ---------------------------------------------------------------------------------------------

test('seam/ui: the /sync panel tells the operator a registered connector has no screen, and does not render blank', async () => {
  const wmsSync = await import('../app/actions/wms-sync.ts')
  const { WmsSyncPanel } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')

  // The REAL facade, with `acme-wms` enabled and configured.
  const data = await wmsSync.getWmsSyncDashboardData()
  assert.notEqual(data, null)
  assert.equal(data!.connectorId, ACME_WMS_ID)
  assert.equal(data!.configured, true, 'the card beside this panel reads CONFIGURED off exactly this')

  const mounted = mountClientComponent(WmsSyncPanel, {
    connectorId: ACME_WMS_ID as WmsConnectorId,
    data,
    onBack: noop,
  })
  const { html } = mounted.render()
  const text = visibleText(html)

  // BEFORE THE FIX: everything below the header was `null`. The operator saw a back link, the
  // connector's name, "Configure the WMS connection…", and then nothing at all.
  assert.match(html, /data-wms-panel-state="no-panel"/, 'the missing panel is a RENDERED state, not an absence')
  assert.match(text, /no configuration screen/i, 'and it says what is missing')
  assert.match(text, new RegExp(ACME_WMS_ID), 'naming the connector id an operator would report')

  // And it must not tell somebody with a live connection to go and re-enter their credentials.
  assert.match(text, /set up and running/i)
  assert.doesNotMatch(text, /is not set up yet/i)
})

/**
 * THE UI HALF OF THE TEST THAT PINNED THE DEFECT (PR #680 (WMS connector removal) round 8, Codex HIGH 1).
 *
 * WHAT IT ASSERTED, AND WHY THAT WAS WRONG. Until round 8 the second half of this case read
 * `assert.match(visibleText(html), /is not set up yet/i, 'and an unconfigured connector is not
 * described as running')`. Its reasoning was sound as far as it went — an unconfigured connector
 * must not be described as running — but the connector it was applied to was NOT unconfigured: the
 * markup said "not set up yet" only because the facade hard-coded `configured: false` whenever a
 * connector declared no dashboard hook, and the fixture's `isConfigured()` said the opposite. So
 * the assertion checked the right SENTENCE against the wrong CONNECTOR, and pinned in place the
 * exact copy that sends an operator to re-enter credentials that were never missing.
 *
 * It is now split: the no-data state with a LIVE connection must say the connection is fine, and
 * the no-data state with an ABSENT connection must say it is not. The second half is what keeps
 * the first from being satisfiable by simply deleting the sentence.
 */
test('seam/ui: a connector WITH a panel but no payload is told apart from one with no panel', async () => {
  const wmsSync = await import('../app/actions/wms-sync.ts')
  const { WmsSyncPanel } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')

  const previous = hooks
  hooks = { [ACME_WMS_ID]: {} }
  try {
    // A connector that declares no dashboard hook: the facade answers with an EMPTY payload map.
    // That is a statement about the BUILD; whether the connection is set up is a separate read.
    const data = await wmsSync.getWmsSyncDashboardData()
    assert.deepEqual(data!.connectorData, {})
    assert.equal(data!.configured, true, 'the connection is live — declaring no panel does not unsay it')

    // Rendered for the SHIPPED connector, which does have a panel, so the miss is the payload.
    const mounted = mountClientComponent(WmsSyncPanel, {
      connectorId: 'mintsoft' as WmsConnectorId,
      data: { ...data!, connectorId: 'mintsoft' as WmsConnectorId },
      onBack: noop,
    })
    const { html } = mounted.render()
    assert.match(html, /data-wms-panel-state="no-data"/)
    assert.match(visibleText(html), /returned no configuration data/i)
    assert.match(
      visibleText(html), /set up and running/i,
      'a live connection is never described as needing credentials — the remedy for "not set up yet" is'
      + ' to re-enter credentials that are already stored',
    )
    assert.doesNotMatch(visibleText(html), /is not set up yet/i)
  } finally {
    hooks = previous
  }
})

test('seam/ui: the SAME no-data state DOES say "not set up" when the connection really is absent', async () => {
  const wmsSync = await import('../app/actions/wms-sync.ts')
  const { WmsSyncPanel } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')

  const previous = hooks
  hooks = { [ACME_WMS_ID]: {} }
  acmeWarehouse.configured = false
  try {
    const data = await wmsSync.getWmsSyncDashboardData()
    assert.equal(data!.configured, false)
    const mounted = mountClientComponent(WmsSyncPanel, {
      connectorId: 'mintsoft' as WmsConnectorId,
      data: { ...data!, connectorId: 'mintsoft' as WmsConnectorId },
      onBack: noop,
    })
    const { html } = mounted.render()
    assert.match(visibleText(html), /is not set up yet/i, 'the sentence still exists, for the connector it is true of')
  } finally {
    acmeWarehouse.configured = true
    hooks = previous
  }
})

test('seam/ui: opening a card that is NOT the active connector says why, instead of doing nothing', async () => {
  // The /sync dashboard used to require the DTO to belong to the card that was clicked; another
  // connector's card therefore fell through to the grid. The click did nothing, and said nothing
  // about why.
  //
  // NOTE WHAT THIS CASE IS AND IS NOT (round 12, Codex MEDIUM). It used to be called "a SECOND
  // enabled connector" while the fixture had only Acme enabled — it never reached that state at
  // all, so the name described a scenario nothing here exercised. Two ENABLED connectors is the
  // AMBIGUOUS state, and it is exercised by its own case below, where the DTO is null because the
  // resolver refuses to pick a winner. This case is the other one: a DTO that belongs to somebody
  // else, which the panel must name rather than render blank.
  const wmsSync = await import('../app/actions/wms-sync.ts')
  const { WmsSyncPanel } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')

  const data = await wmsSync.getWmsSyncDashboardData()
  const mounted = mountClientComponent(WmsSyncPanel, {
    connectorId: 'mintsoft' as WmsConnectorId,
    data,
    onBack: noop,
  })
  const { html } = mounted.render()
  assert.match(html, /data-wms-panel-state="not-active"/)
  assert.match(visibleText(html), /not the active WMS connector/i)
  assert.match(visibleText(html), new RegExp(ACME_WMS_LABEL), 'and it names the one that IS active')
})

/**
 * TWO ENABLED CONNECTORS — the state the case above was NAMED for and never reached
 * (PR #680 (WMS connector removal) round 12, Codex MEDIUM).
 *
 * With more than one WMS connector enabled the resolver answers `ambiguous`, so the facade returns
 * NO dashboard DTO: there is no connector it could name without guessing. The panel then had only
 * `data === null` to go on and said "Only one WMS connector serves the app at a time, and another
 * connector currently does" — a claim that some other connector is serving the app, in the one
 * state where none is, and it pointed the remedy away from the two switches that caused it.
 */
test('seam/ui: with TWO WMS connectors enabled the panel says AMBIGUOUS, not "another connector currently does"', async () => {
  const wmsSync = await import('../app/actions/wms-sync.ts')
  const { WmsSyncPanel } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')

  const previous = pluginState
  pluginState = { mintsoft: true, [ACME_WMS_ID]: true }
  try {
    const data = await wmsSync.getWmsSyncDashboardData()
    assert.equal(data, null, 'ambiguity routes NOWHERE — the facade must not pick a winner')

    const { html } = mountClientComponent(WmsSyncPanel, {
      connectorId: 'mintsoft' as WmsConnectorId,
      data,
      ambiguousConnectorIds: ['mintsoft', ACME_WMS_ID],
      onBack: noop,
    }).render()

    assert.match(html, /data-wms-panel-state="ambiguous"/)
    const text = visibleText(html)
    assert.match(text, new RegExp(ACME_WMS_ID), 'the rows that are fighting are named')
    assert.match(text, /mintsoft/i)
    assert.match(text, /Integration Plugins/i, 'and the remedy points at the screen that caused it')
    assert.doesNotMatch(
      text, /currently does/i,
      'nothing "currently" serves the app when the selection is contradictory',
    )
  } finally {
    pluginState = previous
  }
})

/**
 * THE INTEGRATIONS GRID READS `available` FROM THE REGISTRY, NOT FROM ITSELF
 * (PR #680 (WMS connector removal) round 12, Codex HIGH 2).
 *
 * The WMS cards are derived from the panel record (round 6), and the derivation wrote
 * `available: true` into every one of them — a second source for a fact the connector's own
 * definition states. A connector registered "not offered to operators yet" therefore got a card
 * that was fully clickable, opening the panel and the enable path behind it. The offered ids are
 * resolved from the registry on the server and handed in; this is the only place that turns them
 * into cards.
 */
test('seam/ui: a WMS card is unavailable when the registry does not offer the connector', async () => {
  const { listWmsIntegrationCards } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')

  const offered = listWmsIntegrationCards(['mintsoft'] as never)
  assert.deepEqual(offered.map((card) => card.id), ['mintsoft'], 'every registered id still gets a card')
  assert.equal(offered[0].available, true)

  // THE DEFECT: this used to be `true` regardless, because the grid wrote the flag itself.
  const withheld = listWmsIntegrationCards([])
  assert.deepEqual(withheld.map((card) => card.id), ['mintsoft'], 'the card is still listed…')
  assert.equal(withheld[0].available, false, '…and greyed out rather than silently missing')
})

/**
 * THE GREEN "Configured" BADGE ON THE INTEGRATIONS GRID, for a registered second connector. The grid is the shipped `SyncDashboard`
 * fed the real facade's DTO. Cards come from `WMS_PANEL_ENTRIES`, so Acme is given an entry there, which is what adding a connector does
 * (a `WMS_PANELS` record entry). The other props are inert: with no `?connector=` only the grid renders.
 */
for (const live of [true, false]) {
  test(`seam/ui: the /sync card of a second connector ${live ? 'reads Configured when its connection is live' : 'has no Configured badge when its connection is not live'}`, async () => {
    const wmsSync = await import('../app/actions/wms-sync.ts')
    const { WMS_PANEL_ENTRIES } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')
    const { SyncDashboard } = await import('../app/(dashboard)/sync/sync-dashboard.tsx')

    const entries = WMS_PANEL_ENTRIES as unknown as Array<Record<string, unknown>>
    entries.push({ id: ACME_WMS_ID, label: ACME_WMS_LABEL, description: 'Acme warehouse', logo: null, render: () => null })
    acmeWarehouse.configured = live
    try {
      const data = await wmsSync.getWmsSyncDashboardData()
      assert.equal(data!.connectorId, ACME_WMS_ID)
      const { html } = mountClientComponent(SyncDashboard, {
        // Both WMS cards are on screen, so a badge on the wrong one is visible.
        pluginState: pluginStateWithAcme(true, { mintsoft: true }),
        shoppingCredentials: { url: '', key: '', secret: '' },
        accountingConnected: false,
        wmsData: data,
        availableWmsConnectorIds: ['mintsoft', ACME_WMS_ID],
        ambiguousWmsConnectorIds: [],
      } as never).render()

      const wms = visibleText(html.slice(html.indexOf('Warehouse Management'), html.indexOf('>Accounting<')))
      // Mintsoft's card comes first; Acme's text is everything from its own description's card on.
      const [mintsoft, acme] = wms.split(/(?<=staged? WMS callbacks)/i)
      assert.doesNotMatch(mintsoft!, /Configured/, 'the card of a connector the DTO does not belong to has no badge')
      assert.match(acme!, /Acme warehouse/)
      assert.equal(/\bConfigured\b/.test(acme!), live)
    } finally {
      entries.pop()
      acmeWarehouse.configured = true
    }
  })
}

test('seam/ui: with NO WMS connector enabled the panel still explains itself', async () => {
  const { WmsSyncPanel } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')
  const mounted = mountClientComponent(WmsSyncPanel, {
    connectorId: 'mintsoft' as WmsConnectorId,
    data: null,
    onBack: noop,
  })
  const { html } = mounted.render()
  assert.match(html, /data-wms-panel-state="none-active"/, 'a null DTO renders a state, never nothing')
  // And it does not invent an incumbent: round 12 split this off `not-active`, whose sentence
  // ("another connector currently does") is false with nothing enabled just as it is under
  // ambiguity.
  assert.doesNotMatch(visibleText(mounted.render().html), /currently does/i)
})

test('seam/ui: the SHIPPED connector still renders its own panel', async () => {
  // The negative that keeps the rest honest: a fix that showed the unsupported notice to everybody
  // would pass every assertion above.
  const { WmsSyncPanel } = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')
  const mounted = mountClientComponent(WmsSyncPanel, {
    connectorId: 'mintsoft' as WmsConnectorId,
    data: {
      connectorId: 'mintsoft' as WmsConnectorId,
      connectorLabel: 'Mintsoft',
      configured: true,
      connectorData: { mintsoft: { anything: true } } as Partial<Record<WmsConnectorId, unknown>>,
    },
    onBack: noop,
  })
  const { html } = mounted.render()
  assert.doesNotMatch(html, /data-wms-panel-state/, 'no unsupported state for a connector that has a panel')
  assert.doesNotMatch(visibleText(html), /no configuration screen/i)
})

// ---------------------------------------------------------------------------------------------
// THE ONBOARDING CONNECTION STEP
// ---------------------------------------------------------------------------------------------

async function renderOnboarding(overrides: Record<string, unknown> = {}) {
  const wmsOnboarding = await import('../app/actions/wms-onboarding.ts')
  const { WmsOnboardingConnection } = await import('../components/onboarding/wms-onboarding-connection.tsx')
  const data = await wmsOnboarding.getWmsOnboardingConnectionData()
  const mounted = mountClientComponent(WmsOnboardingConnection, {
    data,
    enabled: true,
    busy: false,
    availableOrderLookupConnectors: [],
    withStepUp,
    onToggle: noop,
    onBusyChange: noop,
    onConnected: noop,
    onError: noop,
    ...overrides,
  } as never)
  return { data, ...mounted.render() }
}

test('seam/ui: the onboarding step tells the operator a registered connector has no setup form', async () => {
  const { data, html } = await renderOnboarding()
  assert.equal(data.connectorId, ACME_WMS_ID)
  assert.equal(data.configured, true, 'the wizard ticks this step off exactly this value')

  // BEFORE THE FIX: an enable switch that was ON, a ticked step, and nothing underneath.
  assert.match(html, /data-wms-connection-state="no-form"/)
  assert.match(visibleText(html), /no setup form/i)
  assert.match(visibleText(html), /already set up/i, 'a live connection is never described as missing credentials')
  assert.doesNotMatch(visibleText(html), /is not set up, and cannot be set up/i)
})

test('seam/ui: an onboarding connector with no connection payload is told apart from one with no form', async () => {
  const previous = hooks
  hooks = { [ACME_WMS_ID]: {} }
  try {
    const { data, html } = await renderOnboarding()
    assert.deepEqual(data.connectorData, {}, 'the facade claims nothing for a connector that ran nothing')
    assert.match(html, /data-wms-connection-state="no-form"/)
    assert.match(visibleText(html), new RegExp(ACME_WMS_LABEL), 'still named from the registry')
    // The wizard's setup tick is this value, so a connector with a live connection and no form in
    // this build must not be presented as a step the operator still has to complete (round 8).
    assert.equal(data.configured, true)
    assert.match(visibleText(html), /already set up/i)
    assert.doesNotMatch(visibleText(html), /is not set up, and cannot be set up/i)
  } finally {
    hooks = previous
  }
})

test('seam/ui: the onboarding step DOES say the connection is missing when it really is', async () => {
  const previous = hooks
  hooks = { [ACME_WMS_ID]: {} }
  acmeWarehouse.configured = false
  try {
    const { data, html } = await renderOnboarding()
    assert.equal(data.configured, false)
    assert.match(visibleText(html), /is not set up, and cannot be set up/i)
  } finally {
    acmeWarehouse.configured = true
    hooks = previous
  }
})

/**
 * The shipped plugin record with the fictitious connector overlaid.
 *
 * `tsc` knows only the SHIPPED id union, so the extra member is added through `Record<string,
 * boolean>` — the widened union exists at runtime, under this file's `mock.module`. The DERIVATION
 * (that registering a connector puts it in the union, the key map and the lock set) is proved in
 * tests/wms-second-connector-seam-plugin-state.test.ts, which installs its mocks before the keys
 * module loads; here the state is just an input to the rule under test.
 */
function pluginStateWithAcme(enabled: boolean, others: Record<string, boolean> = {}): IntegrationPluginState {
  const base: Record<string, boolean> = { ...buildIntegrationPluginState(() => false), ...others, [ACME_WMS_ID]: enabled }
  return base as IntegrationPluginState
}

/**
 * ONE LAYER OUT AGAIN (PR #680 (WMS connector removal) round 8, Codex HIGH 1).
 *
 * The re-audit asked what READS `WmsOnboardingConnectionData.configured`. The wizard's step does —
 * it seeds `wmsConnected` from it and gates Continue on `wmsEnabled ? wmsConnected : true`. So the
 * round-6 behaviour did not merely print misleading copy: with a registered connector enabled and
 * no onboarding form in this build, the Integrations step could never be completed, and the remedy
 * the screen named (finish setting this connector up) was one no screen could perform.
 *
 * Nothing could test it while the rule lived inside a `useEffect` in a 700-line client component —
 * the render harness runs no effects. It is now `isIntegrationsStepReady`, driven here with the
 * `configured` the REAL facade produced for the fictitious connector.
 */
test('seam/ui: the wizard CAN be completed with a registered connector that has no setup form', async () => {
  const wmsOnboarding = await import('../app/actions/wms-onboarding.ts')
  const { isIntegrationsStepReady } = await import('../lib/domain/onboarding/integrations-step-readiness.ts')

  const previous = hooks
  hooks = { [ACME_WMS_ID]: {} }
  try {
    const data = await wmsOnboarding.getWmsOnboardingConnectionData()
    // The plugin state the wizard would hold. Built by overlaying the fictitious connector onto the
    // shipped record rather than by `buildIntegrationPluginState(id => id === ACME_WMS_ID)`: this
    // file's static imports load lib/integration-plugin-keys BEFORE its `mock.module` calls run, so
    // that builder here walks the SHIPPED id list. The derivation itself is proved in
    // tests/wms-second-connector-seam-plugin-state.test.ts, which mocks the ids first.
    const plugins = pluginStateWithAcme(true)
    assert.equal(
      isIntegrationsStepReady(plugins, {
        woocommerce: false, accounting: false, wms: data.configured,
      }),
      true,
      'the connection is live, so the step is complete — it used to be permanently blocked',
    )
  } finally {
    hooks = previous
  }
})

test('seam/ui: and it still CANNOT be completed when that connector is genuinely unconfigured', async () => {
  const wmsOnboarding = await import('../app/actions/wms-onboarding.ts')
  const { isIntegrationsStepReady } = await import('../lib/domain/onboarding/integrations-step-readiness.ts')

  acmeWarehouse.configured = false
  try {
    const data = await wmsOnboarding.getWmsOnboardingConnectionData()
    assert.equal(
      isIntegrationsStepReady(pluginStateWithAcme(true), {
        woocommerce: false, accounting: false, wms: data.configured,
      }),
      false,
      'an enabled WMS with no connection is still an incomplete step — the gate was not removed',
    )
  } finally {
    acmeWarehouse.configured = true
  }
})

test('seam/ui: a DISABLED WMS connector renders no form and no notice', async () => {
  // The switch is off: there is nothing to configure and nothing to complain about. The
  // unsupported notice must not become ambient noise on a page where the connector is simply off.
  const { html } = await renderOnboarding({ enabled: false })
  assert.doesNotMatch(html, /data-wms-connection-state/)
})

// ---------------------------------------------------------------------------------------------
// THE COMPILE-TIME HALF — a registered connector with no panel must not reach the runtime at all
// ---------------------------------------------------------------------------------------------

test('seam/ui: the panel and form registries are TOTAL over the connector id union', async () => {
  const panelModule = await import('../app/(dashboard)/sync/wms-sync-panel.tsx')

  // Every registered connector has a card AND a panel, derived from the same record — so the
  // Integrations grid cannot silently omit one.
  assert.deepEqual(
    panelModule.WMS_PANEL_ENTRIES.map((entry) => entry.id),
    ['mintsoft'],
    'this build ships one WMS panel, and the grid lists exactly the panels that exist',
  )
  for (const entry of panelModule.WMS_PANEL_ENTRIES) {
    assert.equal(typeof entry.label, 'string')
    assert.equal(typeof entry.description, 'string')
    assert.equal(typeof entry.render, 'function')
  }

  const formModule = await import('../components/onboarding/wms-onboarding-connection.tsx')

  // THE COMPILE-TIME ASSERTIONS, and there are two because the obvious one proves the wrong thing.
  //
  // (1) NO KEY MAY BE MISSING. Assigning the record to a mapped type over the WHOLE union fails if
  //     the record is `Partial<…>` or is missing an entry, so a connector id added to
  //     `WMS_CONNECTOR_IDS` with no panel written for it stops `tsc`. This file then does not
  //     compile, which IS the detection — there is no assertion to run.
  const totalPanels: { [K in WmsConnectorId]: WmsConnectorPanel } = panelModule.WMS_PANELS
  const totalForms: { [K in WmsConnectorId]: WmsConnectorConnectionForm } = formModule.WMS_CONNECTION_FORMS
  assert.ok(totalPanels && totalForms)

  // (2) THE KEY TYPE MAY NOT BE WIDENED. (1) alone is satisfied by `Record<string, …>`, which
  //     accepts every id and therefore guarantees nothing — the first attempt at this assertion was
  //     exactly that mistake, and a mutation that widened the record stayed green. Indexing with an
  //     id the union does not contain must be a TYPE ERROR; if it ever compiles, the record has
  //     stopped being a statement about which connectors exist.
  // @ts-expect-error PR #680 (WMS connector removal) r6 (Codex HIGH 1): `acme-wms` is not a registered id, so
  // it is not indexable. Widening WMS_PANELS to `Record<string, …>` makes this line legal.
  assert.equal(panelModule.WMS_PANELS['acme-wms'], undefined)
  // @ts-expect-error PR #680 (WMS connector removal) r6 (Codex HIGH 1): the same, for the onboarding forms.
  assert.equal(formModule.WMS_CONNECTION_FORMS['acme-wms'], undefined)
})
