'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { lockIntegrationPluginSelection } from '@/lib/integration-plugin-selection-lock'
import { logActivity } from '@/lib/activity-log'
import { requireAdmin } from '@/lib/auth/server'
import { getSettingValue } from '@/lib/settings-store'
import { getIntegrationPluginState, INTEGRATION_PLUGIN_SETTING_KEYS, type IntegrationPluginState } from '@/lib/integration-plugins'
import { INTEGRATION_PLUGIN_IDS } from '@/lib/integration-plugin-keys'
import { findIntegrationPluginWriteConflict } from '@/lib/domain/integrations/plugin-catalog'
import { isBaseCurrencyLocked } from '@/lib/base-currency'
import { completePluginSelectionSave, type PluginSelectionSaveResult } from '@/lib/domain/integrations/plugin-save-outcome'
import { runPostCommit } from '@/lib/domain/post-commit'
import type { SettingSaveResult } from '@/lib/domain/settings/setting-save-outcome'
import { reconcileCrontab } from '@/lib/crontab-reconcile'
import { normaliseSkippedSteps, parseSkippedSteps } from '@/lib/domain/onboarding/step-status'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type OnboardingState = {
  complete: boolean
  dismissed: boolean
  currentStepKey: string
  hasStoredProgress: boolean
  /** Optional steps passed without being set up; null when none were ever recorded. */
  skippedSteps: string[] | null
  companyConfigured: boolean
  currencyConfigured: boolean
  productCount: number
  warehouseCount: number
  pluginState: IntegrationPluginState
  isLegacyConfigured: boolean
  shouldShowBanner: boolean
  shouldAllowWizard: boolean
}

const DEFAULT_ORG_NAME = 'onetwoInventory'
const DEFAULT_ONBOARDING_STEP_KEY = 'welcome'

// audit-wrwr: persisted progress is the step KEY (reorder-proof). A legacy numeric
// value saved before this change is treated as "no key", so the user resumes at
// the start rather than being mis-routed by a now-shifted index.
function normalizeStoredStepKey(value: string | null | undefined): string | null {
  if (!value || /^\d+$/.test(value)) return null
  return /^[a-z][a-z-]*$/.test(value) ? value : null
}

function isOrganisationConfigured(org: {
  name: string | null
  legalName: string | null
  vatNumber: string | null
  companyNumber: string | null
  addressLine1: string | null
  addressLine2: string | null
  city: string | null
  county: string | null
  postcode: string | null
  country: string | null
  phone: string | null
  email: string | null
  website: string | null
  logoUrl: string | null
  documentLogoUrl: string | null
} | null): boolean {
  if (!org) return false

  return (
    (!!org.name && org.name !== DEFAULT_ORG_NAME) ||
    !!org.legalName ||
    !!org.vatNumber ||
    !!org.companyNumber ||
    !!org.addressLine1 ||
    !!org.addressLine2 ||
    !!org.city ||
    !!org.county ||
    !!org.postcode ||
    !!org.phone ||
    !!org.email ||
    !!org.website ||
    !!org.logoUrl ||
    !!org.documentLogoUrl ||
    (!!org.country && org.country !== 'GB')
  )
}

async function loadOnboardingFacts() {
  const [completeVal, dismissedVal, stepVal, pluginState, org, productCount, warehouseCount, currencyConfigured, skippedVal] = await Promise.all([
    getSettingValue('onboarding_complete'),
    getSettingValue('onboarding_dismissed'),
    getSettingValue('onboarding_current_step'),
    getIntegrationPluginState(),
    db.organisation.findFirst({
      select: {
        name: true,
        legalName: true,
        vatNumber: true,
        companyNumber: true,
        addressLine1: true,
        addressLine2: true,
        city: true,
        county: true,
        postcode: true,
        country: true,
        phone: true,
        email: true,
        website: true,
        logoUrl: true,
        documentLogoUrl: true,
      },
    }),
    db.product.count(),
    db.warehouse.count({ where: { active: true } }),
    isBaseCurrencyLocked(),
    getSettingValue('onboarding_skipped_steps'),
  ])

  const complete = completeVal === 'true'
  const dismissed = dismissedVal === 'true'
  const hasStoredProgress = stepVal != null
  const currentStepKey = normalizeStoredStepKey(stepVal) ?? DEFAULT_ONBOARDING_STEP_KEY
  const companyConfigured = isOrganisationConfigured(org)
  const pluginsConfigured = Object.values(pluginState).some(Boolean)
  const isLegacyConfigured = !hasStoredProgress && (companyConfigured || currencyConfigured || productCount > 0 || warehouseCount > 1 || pluginsConfigured)
  const shouldAllowWizard = !complete && (hasStoredProgress || !isLegacyConfigured)
  const shouldShowBanner = shouldAllowWizard && !dismissed

  return {
    complete,
    dismissed,
    currentStepKey,
    hasStoredProgress,
    skippedSteps: parseSkippedSteps(skippedVal),
    companyConfigured,
    currencyConfigured,
    productCount,
    warehouseCount,
    pluginState,
    isLegacyConfigured,
    shouldShowBanner,
    shouldAllowWizard,
  }
}

// ---------------------------------------------------------------------------
// Read state
// ---------------------------------------------------------------------------

export async function getOnboardingState(): Promise<OnboardingState> {
  await requireAdmin()
  return loadOnboardingFacts()
}

/**
 * Lightweight check for the dashboard banner — avoids loading full state.
 */
export async function isOnboardingComplete(): Promise<boolean> {
  await requireAdmin()
  const state = await loadOnboardingFacts()
  return state.complete
}

export async function isOnboardingDismissed(): Promise<boolean> {
  await requireAdmin()
  const state = await loadOnboardingFacts()
  return state.dismissed
}

export async function shouldShowOnboardingBanner(): Promise<boolean> {
  await requireAdmin()
  const state = await loadOnboardingFacts()
  return state.shouldShowBanner
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * NOTE THE RETURN TYPE (o3d-osl8 round 10, finding 3, module axis).
 *
 * It used to be `Promise<void>`, and that was the same defect round 9 fixed in `setSetting`: the
 * upsert commits, then `logActivity` and `revalidatePath` are awaited, and either of them rejecting
 * REJECTED a call whose write is durable. The wizard awaits this inside a click handler with no
 * catch, so the rejection surfaces as an unhandled error while the stored step has already moved.
 * The structural rule missed it only because this MODULE was outside the inventory.
 */
export async function setOnboardingStep(stepKey: string, skippedSteps: string[] = []): Promise<SettingSaveResult> {
  await requireAdmin()
  const nextStep = normalizeStoredStepKey(stepKey) ?? DEFAULT_ONBOARDING_STEP_KEY
  const skipped = normaliseSkippedSteps(skippedSteps).join(',')
  // One transaction: the position and what was skipped to get there are one record.
  await db.$transaction(async (tx) => {
    await tx.setting.upsert({
      where: { key: 'onboarding_current_step' },
      create: { key: 'onboarding_current_step', value: nextStep },
      update: { value: nextStep },
    })
    await tx.setting.upsert({
      where: { key: 'onboarding_skipped_steps' },
      create: { key: 'onboarding_skipped_steps', value: skipped },
      update: { value: skipped },
    })
  })
  const postCommit = await runPostCommit(async () => {
    await logActivity({
      entityType: 'SETTING',
      tag: 'settings',
      action: 'updated',
      description: `Updated onboarding step to ${nextStep}`,
    })
    revalidatePath('/onboarding')
  }, 'Failed to record the onboarding step change')
  if (postCommit.status === 'failed') return { status: 'post-commit-failed', step: 'local', error: postCommit.error }
  return { status: 'saved' }
}

export async function completeOnboarding(): Promise<{ success: boolean; error?: string; warning?: string }> {
  await requireAdmin()
  const state = await loadOnboardingFacts()
  if (!state.companyConfigured) {
    return { success: false, error: 'Complete the company details step before finishing setup.' }
  }
  if (!state.currencyConfigured) {
    return { success: false, error: 'Save and lock the base currency before finishing setup.' }
  }

  // ONE TRANSACTION (o3d-osl8 round 11, finding 3). Two independent upserts could commit the first
  // and fail the second, leaving `onboarding_complete = true` with `onboarding_dismissed` still
  // true — a state the wizard reads as "finished AND dismissed" — while the action reported failure.
  await db.$transaction(async (tx) => {
    await tx.setting.upsert({
      where: { key: 'onboarding_complete' },
      create: { key: 'onboarding_complete', value: 'true' },
      update: { value: 'true' },
    })
    await tx.setting.upsert({
      where: { key: 'onboarding_dismissed' },
      create: { key: 'onboarding_dismissed', value: 'false' },
      update: { value: 'false' },
    })
  })
  // POST-COMMIT. Onboarding IS complete at this point; a rejection here left the operator looking
  // at "Failed to complete onboarding" on a wizard that had already finished, with no way forward.
  const postCommit = await runPostCommit(async () => {
    await logActivity({
      entityType: 'SETTING',
      tag: 'settings',
      action: 'updated',
      description: 'Completed onboarding wizard',
    })
    revalidatePath('/dashboard')
    revalidatePath('/onboarding')
  }, 'Failed to record the completed onboarding')
  if (postCommit.status === 'failed') return { success: true, warning: postCommit.error }
  return { success: true }
}

export async function dismissOnboarding(): Promise<SettingSaveResult> {
  await requireAdmin()
  await db.setting.upsert({
    where: { key: 'onboarding_dismissed' },
    create: { key: 'onboarding_dismissed', value: 'true' },
    update: { value: 'true' },
  })
  // The banner's dismiss button awaits this inside a `startTransition` with no catch: a rejection
  // after the commit threw out of the transition AND left the banner on screen, over a preference
  // that is stored.
  const postCommit = await runPostCommit(async () => {
    await logActivity({
      entityType: 'SETTING',
      tag: 'settings',
      action: 'updated',
      description: 'Dismissed onboarding banner',
    })
    revalidatePath('/dashboard')
  }, 'Failed to record the onboarding dismissal')
  if (postCommit.status === 'failed') return { status: 'post-commit-failed', step: 'local', error: postCommit.error }
  return { status: 'saved' }
}

/**
 * THE WIZARD'S FULL-STATE WRITE, OVER EVERY REGISTERED PLUGIN (o3d-m0ad, round 8 Codex HIGH 2).
 *
 * This was a five-member object literal. `IntegrationPluginState` is structurally assignable to it,
 * so passing the broader value was LEGAL — and a sixth id was then dropped by the overwrite below
 * and by the upsert loop, committed nothing, and came back in `committed` at whatever value the
 * database already held. A registered WMS connector could not be enabled through the wizard at all,
 * and nothing said so.
 *
 * It is now THE state type. Adding an id to the registry adds a required member here, so the
 * `tsc` error lands on every caller that does not supply it rather than on nobody.
 */
type PluginStateInput = IntegrationPluginState

/**
 * THREE outcomes, not two (o3d-osl8 round 7, finding 1). The union, the reasoning and the
 * post-commit guard live in lib/domain/integrations/plugin-save-outcome.ts, next to the resolver
 * that consumes them and shared with the Settings screen's writer (round 8, finding 2).
 */
export async function saveOnboardingPluginState(state: PluginStateInput): Promise<PluginSelectionSaveResult> {
  await requireAdmin()

  // A cheap payload-only pre-check, so an obviously contradictory form never opens a transaction.
  // It is NOT the guarantee — `resulting`, below, is (round 6, finding 1). The SAME ruleset the
  // Settings writer applies, in one call (rounds 10 and 12): every exclusivity group, WMS included,
  // and no switching on a connector this build does not offer. The wizard can turn WMS connectors
  // on too, and a second one enabled here was accepted, stored and then routed nowhere.
  const payloadConflict = findIntegrationPluginWriteConflict(state)
  if (payloadConflict) return { status: 'refused', error: payloadConflict }

  // Lock, read, validate, write — in that order, inside one transaction (o3d-osl8 round 6,
  // finding 1). This step writes every exclusivity-bearing key, so the RESULTING state is
  // determined by the payload; the read still matters because the lock it comes with is what stops
  // a concurrent PARTIAL write (saveIntegrationPluginState) from landing between this validation
  // and this commit and leaving both accounting connectors enabled.
  const outcome = await db.$transaction(async (tx): Promise<{ conflict: string } | { committed: IntegrationPluginState }> => {
    // The lock's read is kept as the base so a key this build somehow does not write still carries
    // its stored value — but the spread is no longer followed by a hand-listed overwrite. `state`
    // covers the whole id union, so it overwrites every member, and there is no member for it to
    // miss (o3d-m0ad).
    const current = await lockIntegrationPluginSelection(tx)
    const resulting: IntegrationPluginState = { ...current, ...state }
    const conflict = findIntegrationPluginWriteConflict(resulting)
    if (conflict) return { conflict }

    // EVERY REGISTERED ID, walked from the registry's own list. The loop used to be a literal
    // five-entry tuple, which is what actually dropped a sixth connector: the state shape could
    // have been widened and this would still have written five rows.
    for (const id of INTEGRATION_PLUGIN_IDS) {
      const key = INTEGRATION_PLUGIN_SETTING_KEYS[id]
      const enabled = resulting[id]
      await tx.setting.upsert({
        where: { key },
        create: { key, value: String(enabled) },
        update: { value: String(enabled) },
      })
    }
    return { committed: resulting }
  })
  if ('conflict' in outcome) return { status: 'refused', error: outcome.conflict }

  // EVERYTHING BELOW HAPPENS AFTER THE COMMIT, so none of it may reach the caller as a rejection
  // (round 8, finding 1). Round 7 caught only the scheduler's RETURNED failure; a throw — from
  // syncCrontab's own permission gate, from getCronSecret/getPublicAppUrl, from the activity-log
  // write, from any of them — escaped the union and landed in the caller's "outcome unknown" path,
  // over a selection that is unambiguously stored. The guard is shared with the Settings writer so
  // the shape cannot drift back apart.
  return completePluginSelectionSave({
    committed: outcome.committed,
    postCommit: async () => {
      await logActivity({
        entityType: 'SETTING',
        tag: 'settings',
        action: 'updated',
        description: 'Updated onboarding plugin selection',
        metadata: state,
      })

      // UNCONDITIONAL, and before the scheduler result is inspected (round 7, finding 1). The
      // selection is durable at this point; leaving the route cache holding the previous answer on
      // the scheduler-failure path made the server itself agree with the rolled-back UI, which is
      // how a stale connector survived a reload.
      revalidatePath('/onboarding')
      revalidatePath('/dashboard')

      // The RECONCILIATION, not the gated `syncCrontab` server action (round 9, finding 4): that
      // one re-runs a permission gate whose answer to an invalidated session is a thrown
      // NEXT_REDIRECT, and a post-commit guard is exactly where such a throw must not be classified
      // as an application failure. This action gated with requireAdmin before the transaction.
      // reconcileCrontab logs its own crontab_sync ERROR; what the outcome adds is the committed
      // selection, so the caller can keep showing what is actually stored instead of guessing from
      // its own optimistic copy.
      // ITS `followUpError` IS DELIBERATELY NOT SURFACED HERE (Codex r20 MEDIUM). This step reports ONE
      // outcome, so the only channel available says "the scheduler is behind" — and after a
      // post-write follow-up failure the scheduler is NOT behind: the crontab is applied and what
      // failed is the audit row recording it. Saying so would be the same false sentence the split
      // was made to remove, and the row cannot be recorded by a second attempt at the log that just
      // failed. The crontab result is the answer; the missing record is accepted.
      return reconcileCrontab()
    },
  })
}
