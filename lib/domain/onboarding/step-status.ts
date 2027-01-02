/**
 * What the setup wizard says about each step. A step that was passed without being set up is SKIPPED, never ticked.
 * Import-free: the client component and the server action both use it.
 */

/** The steps that may be passed without doing anything. Company and currency are required. */
export const OPTIONAL_ONBOARDING_STEP_KEYS = ['integrations', 'tax', 'warehouses', 'products', 'opening-stock'] as const

export type OnboardingStepStatus = 'done' | 'skipped' | 'pending'

const isOptional = (key: string) => (OPTIONAL_ONBOARDING_STEP_KEYS as readonly string[]).includes(key)

/** The stored value is a comma-separated list; anything that is not an optional step key is dropped. */
export function normaliseSkippedSteps(keys: readonly string[]): string[] {
  return [...new Set(keys.filter(isOptional))]
}

/** `null` = nothing was ever stored (a wizard started before skips were recorded). */
export function parseSkippedSteps(value: string | null | undefined): string[] | null {
  return value == null ? null : normaliseSkippedSteps(value.split(','))
}

/**
 * The skips to start a resumed wizard with. With nothing stored, an earlier optional step counts as skipped
 * unless the data shows that it was set up.
 */
export function initialSkippedSteps(
  stored: readonly string[] | null,
  priorKeys: readonly string[],
  isSetUp: (key: string) => boolean,
): string[] {
  return stored ? [...stored] : normaliseSkippedSteps(priorKeys.filter((key) => !isSetUp(key)))
}

/** The skips after leaving a step. Going back from an untouched step leaves its record as it was. */
export function skippedAfterLeaving(
  skipped: ReadonlySet<string>,
  leave: { key: string; ready: boolean; forward: boolean },
): Set<string> {
  const next = new Set(skipped)
  if (leave.ready) next.delete(leave.key)
  else if (leave.forward && isOptional(leave.key)) next.add(leave.key)
  return next
}

/** Going back from an untouched step has neither done nor skipped it, so it stays pending (an earlier visit is kept). */
export function countsAsVisited(leave: { ready: boolean; forward: boolean }): boolean {
  return leave.ready || leave.forward
}

/** `setUp` is what the data itself proves (a connection, an extra warehouse, products), which outranks an earlier skip. */
export function onboardingStepStatus(step: { visited: boolean; skipped: boolean; setUp: boolean }): OnboardingStepStatus {
  if (!step.visited) return 'pending'
  return step.skipped && !step.setUp ? 'skipped' : 'done'
}

/** Where a skipped step is set up later. `label` is the menu path as the reader sees it. */
export const ONBOARDING_LATER_LOCATIONS: Record<string, { label: string; href: string }> = {
  integrations: { label: 'Settings > System > Plugins', href: '/settings/system?tab=plugins' },
  tax: { label: 'Settings > Accounting > Tax', href: '/settings/accounting?tab=tax' },
  warehouses: { label: 'Settings > Inventory', href: '/settings/inventory' },
  products: { label: 'Inventory', href: '/inventory' },
  'opening-stock': { label: 'Stock Control > Stock Adjustments', href: '/stock-control/stock-adjustments' },
}
