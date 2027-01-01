'use server'

import { lockTaxRateForEdit } from '@/lib/tax/tax-rate-replaced'
import { INTERNAL_USER_ROLES } from '@/lib/domain/sales/sales-rep'
import { lockTaxCodeWrites } from '@/lib/tax/retired-tax-code-guard'
import { revalidatePath } from 'next/cache'
import { unstable_rethrow } from 'next/navigation'
import { z } from 'zod'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { freshAuthRefusal } from '@/lib/auth/session-gates'
import {
  INTEGRATION_PLUGIN_SETTING_KEYS,
  type IntegrationPluginId,
  type IntegrationPluginState,
} from '@/lib/integration-plugins'
import { findIntegrationPluginWriteConflict } from '@/lib/domain/integrations/plugin-catalog'
import { lockIntegrationPluginSelection } from '@/lib/integration-plugin-selection-lock'
import { completePluginSelectionSave, type PluginSelectionSaveResult } from '@/lib/domain/integrations/plugin-save-outcome'
import { runPostCommit } from '@/lib/domain/post-commit'
import { uniqueViolationTargetsField } from '@/lib/db/prisma-unique-violation'
import { combinePostCommitOutcomes, type SettingSaveResult } from '@/lib/domain/settings/setting-save-outcome'
import { assertWritableSettingKeys } from '@/lib/domain/settings/writable-setting-keys'
import { reconcileCrontab } from '@/lib/crontab-reconcile'
import { normalizePublicAppUrl } from '@/lib/domain/settings/public-app-url-input'
import { validateBackupScheduleInput, type BackupScheduleInput } from '@/lib/domain/settings/backup-schedule-input'
import { toIsoCountryCode } from '@/lib/countries'
import { getSettingValue, maskSettingSecret, serializeSettingValue, SENSITIVE_SETTING_KEYS } from '@/lib/settings-store'
import { isMaskedSecret } from '@/lib/security/secret-mask'
import { BACKUP_SECRET_SETTING_KEYS } from '@/lib/domain/settings/backup-target-input'
import { STOREFRONT_CUSTOMER_EMAIL_ENABLED_AT_KEY, STOREFRONT_CUSTOMER_EMAIL_SETTING_KEY } from '@/lib/domain/storefront-customer-email/constants'
import { refreshMutableDocumentTaxSnapshotsForRate } from '@/lib/tax/document-tax-snapshot-refresh'
import { maybeQueueTaxRateSync } from '@/lib/accounting/tax-rate-sync-trigger'
import {
  planMissingTaxRateCreations,
  type ImsRateForGeneration,
  type MissingTaxRatePreviewResult,
} from '@/lib/tax/generate-missing-tax-rates'
import { xeroReportTaxType, XERO_REPORT_TAX_TYPES } from '@/lib/connectors/xero/tax-rate-report-type'
import { clearOtherDefaultReturnWarehouses, isDefaultReturnWarehouseViolation, DEFAULT_RETURN_WAREHOUSE_RACE_MESSAGE, NO_DEFAULT_RETURN_WAREHOUSE_WARNING } from '@/lib/domain/inventory/default-return-warehouse'
import { goodsInWarehouseEditRefusal } from '@/lib/domain/inventory/goods-in-warehouse'
import { isQuarantineWarehouseType, listQuarantineWarehouseIssues, loadQuarantineBlockers, quarantineLeaveRefusal, quarantineTypeChangeRefusal, quarantineWarehouseSettingsRefusal, readReturnConditionCheckEnabled, type QuarantineWarehouseIssue } from '@/lib/domain/inventory/quarantine-warehouse'
import {
  effectiveTaxRateFromComponents,
  normalizeTaxRateComponents,
  taxRateIsCompoundProfile,
  type TaxRateComponentInput,
} from '@/lib/tax/tax-rate-components'
import { ADJUSTMENT_REASON_DIRECTIONS, type AdjustmentReasonDirection } from '@/lib/domain/inventory/adjustment-reason-direction'
import { purchaseUnitNameKey } from '@/lib/domain/purchasing/purchase-unit-match'

// ---------------------------------------------------------------------------
// Adjustment Reasons
// ---------------------------------------------------------------------------

export type AdjustmentReason = {
  id: string
  name: string
  accountCode: string | null
  sortOrder: number
  active: boolean
  direction: AdjustmentReasonDirection
}

export async function getAdjustmentReasons(activeOnly = false): Promise<AdjustmentReason[]> {
  await requireInternalUser()
  return db.adjustmentReason.findMany({
    where: activeOnly ? { active: true } : undefined,
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, name: true, accountCode: true, sortOrder: true, active: true, direction: true },
  })
}

const reasonSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100),
  accountCode: z.string().max(20).optional().or(z.literal('')),
  sortOrder: z.coerce.number().int().default(0),
  active: z.boolean().default(true),
  direction: z.enum(ADJUSTMENT_REASON_DIRECTIONS, { error: 'Choose whether the reason reduces stock, adds stock or both' }),
})

export type ReasonFormState = {
  errors?: Record<string, string[]>
  message?: string
  success?: boolean
  item?: AdjustmentReason
  /**
   * COMMITTED, but a step after the commit did not complete (o3d-osl8 round 10, finding 3). Additive
   * so no screen has to change to stop reporting a stored value as unsaved; a screen with somewhere
   * to put it can render it.
   */
  warning?: string
}

export type ReasonInput = {
  name: string
  accountCode: string
  sortOrder: number
  active: boolean
  direction: AdjustmentReasonDirection
}

export async function createAdjustmentReason(
  data: ReasonInput
): Promise<ReasonFormState> {
  await requirePermission('settings.company')
  const parsed = reasonSchema.safeParse(data)
  if (!parsed.success) {
    return { errors: parsed.error.flatten().fieldErrors }
  }
  const { name, accountCode, sortOrder, active, direction } = parsed.data
  try {
    const item = await db.adjustmentReason.create({
      data: { name, accountCode: accountCode || null, sortOrder, active, direction },
      select: { id: true, name: true, accountCode: true, sortOrder: true, active: true, direction: true },
    })
    // EVERYTHING BELOW IS POST-COMMIT (o3d-osl8 round 10, finding 3). The row is durable; the audit
    // entry and the cache revalidation are not part of that write, and either of them throwing used
    // to land in the catch below and report "Failed to create reason." over a reason that exists.
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: item.id, tag: 'settings', action: 'created', description: `Created adjustment reason: ${name}` })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the new adjustment reason')
    if (postCommit.status === 'failed') return { success: true, item, warning: postCommit.error }
    return { success: true, item }
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'created', level: 'ERROR', description: `Failed to create adjustment reason: ${name}` })
    return { message: 'Failed to create reason.' }
  }
}

export async function updateAdjustmentReason(
  id: string,
  data: ReasonInput
): Promise<ReasonFormState> {
  await requirePermission('settings.company')
  const parsed = reasonSchema.safeParse(data)
  if (!parsed.success) {
    return { errors: parsed.error.flatten().fieldErrors }
  }
  const { name, accountCode, sortOrder, active, direction } = parsed.data
  try {
    const item = await db.adjustmentReason.update({
      where: { id },
      data: { name, accountCode: accountCode || null, sortOrder, active, direction },
      select: { id: true, name: true, accountCode: true, sortOrder: true, active: true, direction: true },
    })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: item.id, tag: 'settings', action: 'updated', description: `Updated adjustment reason: ${name}` })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the adjustment reason change')
    if (postCommit.status === 'failed') return { success: true, item, warning: postCommit.error }
    return { success: true, item }
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'updated', level: 'ERROR', description: `Failed to update adjustment reason: ${name}` })
    return { message: 'Failed to update reason.' }
  }
}

export async function deleteAdjustmentReason(id: string): Promise<{ error?: string; warning?: string }> {
  await requirePermission('settings.company')
  try {
    await db.adjustmentReason.delete({ where: { id } })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'deleted', description: 'Deleted adjustment reason' })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the adjustment reason deletion')
    // The row is GONE. Reporting an error here would invite a retry of a delete that succeeded.
    if (postCommit.status === 'failed') return { warning: postCommit.error }
    return {}
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'deleted', level: 'ERROR', description: 'Failed to delete adjustment reason' })
    return { error: 'Failed to delete reason.' }
  }
}

// ---------------------------------------------------------------------------
// Tax Rates
// ---------------------------------------------------------------------------

export type TaxCategoryValue = 'STANDARD' | 'REDUCED' | 'SECOND_REDUCED' | 'ZERO' | 'EXEMPT'

export type TaxRateRow = {
  id: string
  name: string
  rate: number
  type: string
  usedFor: string
  accountingTaxType: string | null
  countryCode: string | null
  taxCategory: TaxCategoryValue
  isCompound: boolean
  reverseCharge: boolean
  reportingCategory: string | null
  isDefault: boolean
  active: boolean
  /** Set when a tax re-key replaced this rate: it is read-only and the replacement is this id. */
  replacedById: string | null
  components: {
    id: string
    name: string
    rate: number
    compoundOnPrevious: boolean
    accountingTaxType: string | null
    sortOrder: number
    active: boolean
  }[]
}

const TAX_CATEGORIES: TaxCategoryValue[] = ['STANDARD', 'REDUCED', 'SECOND_REDUCED', 'ZERO', 'EXEMPT']

function normaliseTaxCategory(input: unknown): TaxCategoryValue {
  if (typeof input === 'string' && (TAX_CATEGORIES as string[]).includes(input)) {
    return input as TaxCategoryValue
  }
  return 'STANDARD'
}

export async function getTaxRates(activeOnly = true): Promise<TaxRateRow[]> {
  await requireInternalUser()
  const rows = await db.taxRate.findMany({
    where: activeOnly ? { active: true } : undefined,
    orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    select: {
      id: true,
      name: true,
      rate: true,
      type: true,
      usedFor: true,
      accountingTaxType: true,
      countryCode: true,
      taxCategory: true,
      isCompound: true,
      reverseCharge: true,
      reportingCategory: true,
      isDefault: true,
      active: true,
      replacedById: true,
      components: {
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          rate: true,
          compoundOnPrevious: true,
          accountingTaxType: true,
          sortOrder: true,
          active: true,
        },
      },
    },
  })
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    rate: Number(r.rate),
    type: r.type,
    usedFor: r.usedFor,
    accountingTaxType: r.accountingTaxType,
    countryCode: r.countryCode,
    taxCategory: r.taxCategory as TaxCategoryValue,
    isCompound: r.isCompound,
    reverseCharge: r.reverseCharge,
    reportingCategory: r.reportingCategory,
    isDefault: r.isDefault,
    active: r.active,
    replacedById: r.replacedById,
    components: r.components.map((component) => ({
      id: component.id,
      name: component.name,
      rate: Number(component.rate),
      compoundOnPrevious: component.compoundOnPrevious,
      accountingTaxType: component.accountingTaxType,
      sortOrder: component.sortOrder,
      active: component.active,
    })),
  }))
}

/**
 * The tax-rate push is retired (the accounting system is the tax-rate master), so saving a rate with components returns the refusal
 * from `maybeQueueTaxRateSync`. It used to be dropped, leaving the operator no sign that nothing was sent. It is now one WARNING in the
 * activity log; the save itself is unchanged and stays a success.
 */
async function noteTaxRateSyncRefusal(rateName: string, refusal: { refused: true; message: string }, componentCount: number): Promise<void> {
  if (componentCount === 0) return
  await logActivity({
    entityType: 'SETTING',
    tag: 'settings',
    action: 'tax_rate_sync_refused_master',
    level: 'WARNING',
    description: `Tax rate "${rateName}" was saved in IMS only. ${refusal.message}`,
  })
}

export async function createTaxRate(input: {
  name: string
  rate: number
  usedFor: string
  accountingTaxType?: string
  countryCode?: string | null
  taxCategory?: TaxCategoryValue
  isCompound?: boolean
  reverseCharge?: boolean
  reportingCategory?: string | null
  components?: TaxRateComponentInput[]
}): Promise<{ success: boolean; error?: string; warning?: string }> {
  await requirePermission('settings.company')
  try {
    // o3d-r30: same write-time TaxType validation as updateTaxRate — createTaxRate is also a
    // caller-controlled accountingTaxType write, so it must not bypass the guard.
    if (input.accountingTaxType) {
      const { validateAccountingTaxTypeForWrite } = await import('@/lib/accounting/accounting-tax-type-validation')
      const check = await validateAccountingTaxTypeForWrite(input.accountingTaxType)
      if (!check.ok) return { success: false, error: check.error }
    }
    const components = normalizeTaxRateComponents(input.components)
    const effectiveRate = effectiveTaxRateFromComponents(components) ?? input.rate
    const created = await db.taxRate.create({
      data: {
        name: input.name,
        rate: effectiveRate,
        usedFor: input.usedFor || 'BOTH',
        accountingTaxType: input.accountingTaxType || null,
        countryCode: input.countryCode ? input.countryCode.toLowerCase() : null,
        taxCategory: normaliseTaxCategory(input.taxCategory),
        isCompound: input.isCompound ?? taxRateIsCompoundProfile(components),
        reverseCharge: input.reverseCharge ?? false,
        reportingCategory: input.reportingCategory?.trim() || null,
        components: components.length > 0 ? {
          create: components.map((component) => ({
            name: component.name,
            rate: component.rate,
            compoundOnPrevious: component.compoundOnPrevious,
            accountingTaxType: component.accountingTaxType,
            sortOrder: component.sortOrder,
            active: component.active,
          })),
        } : undefined,
      },
      select: {
        id: true,
        name: true,
        accountingTaxType: true,
        components: {
          select: {
            name: true,
            rate: true,
            compoundOnPrevious: true,
            accountingTaxType: true,
            active: true,
          },
        },
      },
    })
    // EVERYTHING BELOW IS POST-COMMIT (o3d-osl8 round 10, finding 3 — the SECOND site of this shape,
    // and the one the round-9 structural test could not see, because it recognised a commit by two
    // hand-listed call spellings and this one commits through a bare Prisma create).
    // `maybeQueueTaxRateSync` (now a refusing no-op) used to reach the accounting connector, the most likely of the
    // three to fail — and its failure used to report `success: false` over a rate that EXISTS,
    // inviting the operator to create it a second time.
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'created', description: `Created tax rate: ${input.name} (${input.rate}%)` })
      await noteTaxRateSyncRefusal(created.name, await maybeQueueTaxRateSync({
        id: created.id,
        name: created.name,
        accountingTaxType: created.accountingTaxType,
        components: created.components.map((component) => ({
          name: component.name,
          rate: Number(component.rate),
          compoundOnPrevious: component.compoundOnPrevious,
          accountingTaxType: component.accountingTaxType,
          active: component.active,
        })),
      }), created.components.length)
      revalidatePath('/settings', 'layout')
    }, 'Failed to complete follow-up work after the tax rate was created')
    if (postCommit.status === 'failed') return { success: true, warning: postCommit.error }
    return { success: true }
  } catch (e) {
    // FIRST: the guard above deliberately RETHROWS Next's control-flow exceptions, and this catch
    // would otherwise swallow the redirect it took care to preserve.
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'created', level: 'ERROR', description: `Failed to create tax rate: ${input.name}` })
    return { success: false, error: String(e) }
  }
}

export async function updateTaxRate(id: string, input: {
  name?: string
  rate?: number
  usedFor?: string
  accountingTaxType?: string
  countryCode?: string | null
  taxCategory?: TaxCategoryValue
  isCompound?: boolean
  reverseCharge?: boolean
  reportingCategory?: string | null
  components?: TaxRateComponentInput[]
  active?: boolean
}): Promise<{ success: boolean; error?: string; warning?: string }> {
  await requirePermission('settings.company')
  try {
    // o3d-r30: validate a mapped accounting TaxType against Xero's LIVE rate set before persisting. The
    // mapper UI is populated from a (now cacheable) display list, so a rate archived in Xero after it was
    // shown must not be persisted here and break later invoice/bill sync. Fails CLOSED when Xero is
    // unreachable (can't confirm) rather than trust an unvalidated type.
    // o3d-6thk1 round 3: remembered BEFORE the live validation, re-checked under the mapping lock in the write.
    const connection = input.accountingTaxType
      ? await (await import('@/lib/connectors/xero/connection-fence')).captureXeroConnection()
      : null
    if (input.accountingTaxType) {
      const { validateAccountingTaxTypeForWrite } = await import('@/lib/accounting/accounting-tax-type-validation')
      const check = await validateAccountingTaxTypeForWrite(input.accountingTaxType)
      if (!check.ok) return { success: false, error: check.error }
    }
    const summary = await db.$transaction(async (tx) => {
      // EVERY edit takes the selection lock FIRST, unconditionally, before the fence and before the row lock, and holds it to the commit. The enqueue guard reads the rate's code, reverseCharge,
      // active and replaced state under the same lock (lib/tax/retired-tax-code-guard.ts), so a verdict it reached stands until the producer commits whichever of those fields this edit changes.
      // Order for everyone: selection lock, then the WooCommerce mapping lock, then rows.
      await lockTaxCodeWrites(tx)
      if (input.accountingTaxType) {
        await (await import('@/lib/connectors/xero/connection-fence')).assertXeroConnectionUnchanged(tx as never, connection)
      }
      const components = input.components === undefined ? undefined : normalizeTaxRateComponents(input.components)
      const effectiveRate = components === undefined ? input.rate : (effectiveTaxRateFromComponents(components) ?? input.rate)
      // A rate a tax re-key replaced is read-only, and the row lock serialises this edit with the re-key apply (lib/tax/tax-rate-replaced.ts).
      await lockTaxRateForEdit(tx, id, input)
      const oldRate = await tx.taxRate.findUnique({
        where: { id },
        select: { id: true, name: true, rate: true },
      })
      if (!oldRate) throw new Error(`Tax rate ${id} not found`)
      const updated = await tx.taxRate.update({
        where: { id },
        data: {
          ...(input.name !== undefined && { name: input.name }),
          ...(effectiveRate !== undefined && { rate: effectiveRate }),
          ...(input.usedFor !== undefined && { usedFor: input.usedFor }),
          ...(input.accountingTaxType !== undefined && { accountingTaxType: input.accountingTaxType || null }),
          ...(input.countryCode !== undefined && { countryCode: input.countryCode ? input.countryCode.toLowerCase() : null }),
          ...(input.taxCategory !== undefined && { taxCategory: normaliseTaxCategory(input.taxCategory) }),
          ...(input.isCompound !== undefined && { isCompound: input.isCompound }),
          ...(input.reverseCharge !== undefined && { reverseCharge: input.reverseCharge }),
          ...(input.reportingCategory !== undefined && { reportingCategory: input.reportingCategory?.trim() || null }),
          ...(input.active !== undefined && { active: input.active }),
        },
        select: { id: true, name: true, rate: true },
      })
      if (components !== undefined) {
        await tx.taxRateComponent.deleteMany({ where: { taxRateId: id } })
        if (components.length > 0) {
          await tx.taxRateComponent.createMany({
            data: components.map((component) => ({
              taxRateId: id,
              name: component.name,
              rate: component.rate,
              compoundOnPrevious: component.compoundOnPrevious,
              accountingTaxType: component.accountingTaxType,
              sortOrder: component.sortOrder,
              active: component.active,
            })),
          })
        }
        await tx.taxRate.update({
          where: { id },
          data: {
            isCompound: input.isCompound ?? taxRateIsCompoundProfile(components),
          },
        })
      }
      return refreshMutableDocumentTaxSnapshotsForRate(tx, { oldRate, newRate: updated })
    })

    // EVERYTHING BELOW IS POST-COMMIT (o3d-osl8 round 9, finding 1 — found by the structural rule in
    // tests/settings/post-commit-contract.test.ts, not by another hand sweep). The tax rate, its
    // components and the document snapshot refresh are durable at this point. The activity row, the
    // read-back, the accounting-sync enqueue and the cache revalidation are not part of that write,
    // and any of them throwing used to land in the outer catch below and report `success: false` —
    // over a rate that HAS been updated. The Xero mapper then shows a red error and invites a retry
    // of a mapping that already landed.
    const postCommit = await runPostCommit(async () => {
      await logActivity({
        entityType: 'SETTING',
        entityId: id,
        tag: 'settings',
        action: 'updated',
        description: `Updated tax rate: ${input.name ?? id}`,
        metadata: summary,
      })
      const refreshed = await db.taxRate.findUnique({
      where: { id },
        select: {
          id: true,
          name: true,
          accountingTaxType: true,
          components: {
            select: {
              name: true,
              rate: true,
              compoundOnPrevious: true,
              accountingTaxType: true,
              active: true,
            },
          },
        },
      })
      if (refreshed) {
        await noteTaxRateSyncRefusal(refreshed.name, await maybeQueueTaxRateSync({
          id: refreshed.id,
          name: refreshed.name,
          accountingTaxType: refreshed.accountingTaxType,
          components: refreshed.components.map((component) => ({
            name: component.name,
            rate: Number(component.rate),
            compoundOnPrevious: component.compoundOnPrevious,
            accountingTaxType: component.accountingTaxType,
            active: component.active,
          })),
        }), refreshed.components.length)
      }
      revalidatePath('/settings', 'layout')
      revalidatePath('/sales')
      revalidatePath('/purchase-orders')
    }, 'Failed to complete follow-up work after the tax rate was updated')

    // `success: true` because it IS. The warning is additive so no caller has to change to stop
    // reporting a stored rate as unsaved; a caller that wants to surface it can.
    if (postCommit.status === 'failed') return { success: true, warning: postCommit.error }
    return { success: true }
  } catch (e) {
    // FIRST (o3d-osl8 round 9, finding 4). This catch now sits outside a guard that deliberately
    // RETHROWS Next's control-flow exceptions, so without this line it would swallow the redirect
    // the guard just took care to preserve — and report a committed update as a failed one on the
    // way past. `unstable_rethrow` returns silently for ordinary errors.
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'updated', level: 'ERROR', description: `Failed to update tax rate: ${input.name ?? id}` })
    return { success: false, error: String(e) }
  }
}

/**
 * Auto-link IMS tax rates to Xero tax types by matching name (case-insensitive).
 * Fetches the live list of Xero tax rates and, for each IMS TaxRate whose
 * accountingTaxType is unset, sets it to the TaxType code of the Xero rate
 * with a matching name.
 */
export async function autoLinkXeroTaxRates(): Promise<{
  success: boolean
  linked: number
  alreadyLinked: number
  unmatched: string[]
  xeroRatesCount: number
  error?: string
  warning?: string
}> {
  await requirePermission('settings.company')
  try {
    const { getXeroTaxRates } = await import('@/lib/connectors/xero/accounts')
    // o3d-6thk1 round 3: the tax types read below belong to the organisation connected NOW; the write is
    // refused under the mapping lock if a rebind happened in between (connection-fence.ts).
    const { captureXeroConnection, assertXeroConnectionUnchanged } = await import('@/lib/connectors/xero/connection-fence')
    const connection = await captureXeroConnection()
    const result = await getXeroTaxRates()
    if (!result) {
      return { success: false, linked: 0, alreadyLinked: 0, unmatched: [], xeroRatesCount: 0, error: 'Failed to fetch Xero tax rates (not connected?)' }
    }
    const xeroByName = new Map<string, { taxType: string; name: string; rate: number }>()
    for (const x of result.taxRates) {
      xeroByName.set(x.name.trim().toLowerCase(), x)
    }

    const imsRates = await db.taxRate.findMany({
      where: { active: true },
      select: { id: true, name: true, accountingTaxType: true },
    })

    let linked = 0
    let alreadyLinked = 0
    const unmatched: string[] = []

    // ONE TRANSACTION FOR THE WHOLE LINK (o3d-osl8 round 11, finding 3). Row-at-a-time these each
    // committed on their own, so a failure on mapping seventeen left sixteen mappings durable and
    // the catch below reported `linked: 0` — a claim that nothing landed, over rows that had. The
    // set is small (active tax rates) and the caller's recovery is to run the link again, so
    // all-or-nothing is both cheap and the only outcome the return value can honestly describe.
    const plan = imsRates.flatMap((ims) => {
      if (ims.accountingTaxType) { alreadyLinked++; return [] }
      const match = xeroByName.get(ims.name.trim().toLowerCase())
      if (!match) { unmatched.push(ims.name); return [] }
      return [{ id: ims.id, taxType: match.taxType }]
    })
    await db.$transaction(async (tx) => {
      await assertXeroConnectionUnchanged(tx as never, connection)
      for (const entry of plan) {
        // updateMany with replacedById: null: a rate a tax re-key replaced is never given a code again (lib/tax/tax-rate-replaced.ts).
        await tx.taxRate.updateMany({ where: { id: entry.id, replacedById: null }, data: { accountingTaxType: entry.taxType } })
      }
    })
    linked = plan.length

    // POST-COMMIT. The mappings are already written, one row at a time — reporting `success: false`
    // here would claim NONE of them landed, and the screen's recovery is to run the link again.
    const postCommit = await runPostCommit(async () => {
      await logActivity({
        entityType: 'SETTING',
        tag: 'settings',
        action: 'xero_tax_rates_linked',
        description: `Auto-linked ${linked} IMS tax rate(s) to Xero tax types (${alreadyLinked} already linked, ${unmatched.length} unmatched)`,
        metadata: { linked, alreadyLinked, unmatched, xeroRatesCount: result.taxRates.length },
      })
      revalidatePath('/settings/accounting')
    }, 'Failed to record the auto-link')
    return {
      success: true,
      linked,
      alreadyLinked,
      unmatched,
      xeroRatesCount: result.taxRates.length,
      ...(postCommit.status === 'failed' ? { warning: postCommit.error } : {}),
    }
  } catch (e) {
    unstable_rethrow(e)
    return { success: false, linked: 0, alreadyLinked: 0, unmatched: [], xeroRatesCount: 0, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Import IMS tax rates from the stored Xero list (Xero is the tax-rate master)
// ---------------------------------------------------------------------------

export type PurchaseTaxImportActionResult =
  | { success: true; applied: boolean; wrote: boolean; plan: import('@/lib/tax/purchase-tax-import').PurchaseTaxImportPlan; warning?: string }
  | { success: false; error: string }

/**
 * READ-ONLY. What "Import purchase tax rates from Xero" would do with the current options: the rates it would create, the sales-side rates it would narrow, the rates
 * Xero does not list, and every refusal by code. Reads the STORED Xero list; never calls Xero.
 */
export async function previewPurchaseTaxImport(input: { narrowSalesTypes?: boolean; deactivateAbsent?: boolean; replaceDiffering?: boolean } = {}): Promise<PurchaseTaxImportActionResult> {
  await requirePermission('settings.company')
  try {
    const { runPurchaseTaxImport } = await import('@/lib/tax/purchase-tax-import')
    const result = await runPurchaseTaxImport({ apply: false, narrowSalesTypes: input.narrowSalesTypes === true, deactivateAbsent: input.deactivateAbsent === true, replaceDiffering: input.replaceDiffering === true, mirrorSales: true })
    return { success: true, applied: false, wrote: false, plan: result.plan }
  } catch (e) {
    unstable_rethrow(e)
    return { success: false, error: String(e) }
  }
}

/**
 * Create the missing PURCHASE tax rates (INPUT2, ZERORATEDINPUT, NONE) from the stored Xero list, and - only when asked - narrow sales-side BOTH rates to SALES and
 * deactivate rates Xero does not list. Idempotent; never deletes; never changes the rate or type of an existing row; never writes to Xero (see lib/tax/purchase-tax-import.ts).
 */
export async function importPurchaseTaxRatesFromXero(input: { narrowSalesTypes?: boolean; deactivateAbsent?: boolean; replaceDiffering?: boolean } = {}): Promise<PurchaseTaxImportActionResult> {
  await requirePermission('settings.company')
  try {
    const { runPurchaseTaxImport } = await import('@/lib/tax/purchase-tax-import')
    const result = await runPurchaseTaxImport({ apply: true, narrowSalesTypes: input.narrowSalesTypes === true, deactivateAbsent: input.deactivateAbsent === true, replaceDiffering: input.replaceDiffering === true, mirrorSales: true })
    const { plan } = result
    // POST-COMMIT: the rows are already written; a failure to log or revalidate must not read as a failed import.
    const postCommit = await runPostCommit(async () => {
      if (result.wrote) {
        await logActivity({
          entityType: 'SETTING',
          tag: 'settings',
          action: 'purchase_tax_rates_imported_from_xero',
          description: `Imported purchase tax rates from the stored Xero list: ${plan.creates.length} created, ${plan.narrow.length} narrowed to sales only, ${plan.notInXero.filter((r) => r.deactivate).length} deactivated (${plan.refusals.length} refused)`,
          metadata: {
            created: plan.creates.map((c) => ({ taxType: c.taxType, name: c.name, rate: c.rate })),
            narrowed: plan.narrow.map((n) => ({ id: n.id, taxType: n.taxType })),
            deactivated: plan.notInXero.filter((r) => r.deactivate).map((r) => ({ id: r.id, taxType: r.taxType })),
            refusals: plan.refusals,
          },
        })
      }
      revalidatePath('/settings/accounting')
    }, 'Failed to record the import')
    return { success: true, applied: result.applied, wrote: result.wrote, plan, ...(postCommit.status === 'failed' ? { warning: postCommit.error } : {}) }
  } catch (e) {
    unstable_rethrow(e)
    return { success: false, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// VAT difference report (Xero, IMS and WooCommerce use ONE set of VAT rates; Xero is the master)
// ---------------------------------------------------------------------------

export type VatDifferenceActionResult =
  | { success: true; report: import('@/lib/tax/vat-difference-report').VatDifferenceReport }
  | { success: false; error: string }

/**
 * READ-ONLY. Compares the VAT rates of Xero (the stored, proven copy of its list; Xero is never called), IMS and WooCommerce
 * (GET /taxes, every page, through the reconciliation pack's GET-only transport with the stored credentials) and returns every difference
 * with a reason code. A side that cannot be read or proven is returned as a refusal, never as "no differences". Writes nothing anywhere: at P1
 * the owner corrects WooCommerce by hand from this report (lib/tax/vat-difference-report.ts).
 */
export async function getVatDifferenceReport(): Promise<VatDifferenceActionResult> {
  await requirePermission('settings.company')
  try {
    const { runVatDifferenceReport, createStoredWooPort } = await import('@/lib/tax/vat-difference-run')
    const report = await runVatDifferenceReport({ db, now: () => new Date(), woo: createStoredWooPort() })
    return { success: true, report }
  } catch (e) {
    unstable_rethrow(e)
    return { success: false, error: 'The VAT difference report could not be produced.' }
  }
}

// ---------------------------------------------------------------------------
// Re-key IMS tax rates to the custom tax codes of the connected Xero organisation (lib/tax/tax-rekey.ts)
// ---------------------------------------------------------------------------

export type TaxRekeyActionResult =
  | { success: true; applied: boolean; wrote: boolean; plan: import('@/lib/tax/tax-rekey').RekeyPlan | null; refusal: import('@/lib/tax/tax-rekey').RekeyRefusal | null; written: import('@/lib/tax/tax-rekey').RekeyWriteResult | null; hold: import('@/lib/tax/tax-rekey').XeroHoldState }
  | { success: false; error: string }

/**
 * READ-ONLY. The plan for re-keying the IMS rates that carry a custom Xero tax code (TAX001..TAXnnn) to the same-named type of the Xero organisation connected now, with its
 * digest. Reads the STORED Xero list (proven first); never calls Xero; writes nothing.
 */
export async function previewTaxRekey(input: { clearUnresolved?: boolean } = {}): Promise<TaxRekeyActionResult> {
  await requirePermission('settings.company')
  try {
    const { runTaxRekey } = await import('@/lib/tax/tax-rekey')
    const result = await runTaxRekey({ apply: false, clearUnresolved: input.clearUnresolved === true })
    return { success: true, applied: false, wrote: false, plan: result.plan, refusal: result.refusal, written: null, hold: result.hold }
  } catch (e) {
    unstable_rethrow(e)
    return { success: false, error: 'The re-key plan could not be produced.' }
  }
}

/**
 * Apply the plan whose `confirm` digest the operator saw. One transaction inside the Xero connection fence; a changed plan (different digest) writes nothing; unposted documents
 * refuse unless `allowUnposted`; queued payloads always refuse. Idempotent. New rows are created and old rows deactivated, never edited; defaults and storefront mappings are re-pointed.
 */
export async function applyTaxRekey(input: { confirm: string; allowUnposted?: boolean; clearUnresolved?: boolean }): Promise<TaxRekeyActionResult> {
  await requirePermission('settings.company')
  try {
    const { runTaxRekey } = await import('@/lib/tax/tax-rekey')
    const result = await runTaxRekey({ apply: true, confirm: input.confirm, allowUnposted: input.allowUnposted === true, clearUnresolved: input.clearUnresolved === true })
    await runPostCommit(async () => { revalidatePath('/settings/accounting') }, 'Failed to refresh the tax settings')
    return { success: true, applied: result.applied, wrote: result.wrote, plan: result.plan, refusal: result.refusal, written: result.written, hold: result.hold }
  } catch (e) {
    unstable_rethrow(e)
    return { success: false, error: 'The re-key could not be applied.' }
  }
}

// ---------------------------------------------------------------------------
// Generate + map missing accounting tax rates (onetwo3d-ims-30tg)
// ---------------------------------------------------------------------------

/** Load every ACTIVE IMS TaxRate (with active components) in the shape the
 *  connector-agnostic planner expects. */
async function loadImsRatesForGeneration(): Promise<ImsRateForGeneration[]> {
  const rows = await db.taxRate.findMany({
    where: { active: true },
    select: {
      id: true,
      name: true,
      rate: true,
      usedFor: true,
      reportingCategory: true,
      accountingTaxType: true,
      active: true,
      components: {
        where: { active: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { name: true, rate: true, compoundOnPrevious: true },
      },
    },
  })
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    rate: Number(r.rate),
    usedFor: r.usedFor,
    reportingCategory: r.reportingCategory,
    accountingTaxType: r.accountingTaxType,
    active: r.active,
    components: r.components.map((c) => ({
      name: c.name,
      rate: Number(c.rate),
      compoundOnPrevious: c.compoundOnPrevious,
    })),
  }))
}

/**
 * Preview which Xero tax rates WOULD be created for active, unmapped IMS rates
 * with no existing Xero name-match. Read-only: nothing is written to Xero.
 * The UI shows this list in a confirmation dialog before generating.
 */
export async function previewMissingXeroTaxRates(): Promise<MissingTaxRatePreviewResult> {
  await requirePermission('settings.company')
  try {
    const { getXeroTaxRates } = await import('@/lib/connectors/xero/accounts')
    const result = await getXeroTaxRates()
    if (!result) {
      return { success: false, toCreate: [], alreadyMapped: 0, skippedExisting: 0, externalRatesCount: 0, supported: true, error: 'Failed to fetch Xero tax rates (not connected?)' }
    }
    const imsRates = await loadImsRatesForGeneration()
    const plan = planMissingTaxRateCreations(
      imsRates,
      result.taxRates.map((x) => ({ name: x.name, ratePct: x.rate })),
    )
    return {
      success: true,
      toCreate: plan.toCreate.map((rate) => ({
        taxRateId: rate.id,
        name: rate.name,
        ratePct: rate.rate * 100,
        reportingCategory: rate.reportingCategory,
        reportType: xeroReportTaxType({ reportingCategory: rate.reportingCategory, usedFor: rate.usedFor, name: rate.name, rate: rate.rate }),
      })),
      alreadyMapped: plan.alreadyMapped.length,
      skippedExisting: plan.skippedExisting.length,
      externalRatesCount: result.taxRates.length,
      supported: true,
      reportTypeOptions: XERO_REPORT_TAX_TYPES,
    }
  } catch (e) {
    return { success: false, toCreate: [], alreadyMapped: 0, skippedExisting: 0, externalRatesCount: 0, supported: true, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Account Codes (from active accounting integration)
// ---------------------------------------------------------------------------

export type AccountCodeOption = { code: string; name: string; type: string }

export async function getAccountCodes(): Promise<AccountCodeOption[]> {
  // o3d-512h round 2 — the THIRD instance of the getEmailSettings class, and the
  // one the reviewer predicted. listAccountCodes resolves the active connector and
  // reads the stored chart of accounts (lib/connectors/xero/accounts.ts:
  // listStoredAccounts → db.accountingAccount), which is EXACTLY the data this
  // branch already guarded with requirePermission('sync') on
  // xero-sync.ts:getAccountingAccounts. Guarding one endpoint onto a table while a
  // sibling serves the same rows under requireAuth is not a boundary, it is a
  // detour — and it survived the first sweep because the read happens two modules
  // away, so nothing in this file looks like an accounting read.
  //
  // 'sync' matches the gate already established for this table, so ADMIN and
  // MANAGER keep the reach they had through the sibling; the sole caller
  // (/settings/inventory) gates on 'settings.company' and is ADMIN-only anyway.
  await requirePermission('sync')
  const { listAccountCodes } = await import('@/lib/accounting')
  return listAccountCodes()
}

// ---------------------------------------------------------------------------
// Global Settings (key-value)
// ---------------------------------------------------------------------------

export async function getSetting(key: string): Promise<string | null> {
  await requireInternalUser()
  // o3d-512h: getSetting takes an arbitrary key and getSettingValue DECRYPTS the
  // sensitive ones (lib/settings-store.ts:deserializeSettingValue), so with only
  // requireAuth this 'use server' export handed any authenticated principal —
  // WAREHOUSE, READONLY, even SUPPLIER — the SMTP password, the WooCommerce
  // consumer secret, the Xero client secret and every other stored credential,
  // just by naming the key.
  //
  // Gating the settings PAGES does not close this: a Server Action is its own
  // addressable endpoint and is reached without going through any page. The
  // legitimate callers of the sensitive keys are the backup and sales settings
  // pages, which are ADMIN-only, so 'settings' costs them nothing.
  if (SENSITIVE_SETTING_KEYS.has(key)) {
    await requirePermission('settings')
    // SEC-M9: this action has no step-up gate, so it never returns a credential in clear, not even
    // to an ADMIN. It answers "is one configured" (and, outside the backup keys, what it starts
    // with), which is all the screens that call it need. Writing a credential goes through the dedicated
    // fresh-auth actions; a masked value posted back is ignored by them.
    const stored = await getSettingValue(key)
    // The backup target secrets get no preview at all: not even their first characters leave the server.
    return stored === null ? null : maskSettingSecret(key, stored, BACKUP_SECRET_SETTING_KEYS.includes(key) ? 0 : 4)
  }
  return getSettingValue(key)
}

export type UserOption = { id: string; name: string; email: string }

export async function getUsers(): Promise<UserOption[]> {
  // o3d-512h round 3 — this was the entry in the authentication-only inventory that
  // was already unsafe when the inventory was written. It returns the ACTIVE STAFF
  // DIRECTORY (id, display name, work email) for the sales-page assignee filter, and
  // under requireAuth it returned it to SUPPLIER — an external company — as a
  // ready-made phishing list against the buyer's own colleagues. The sibling that
  // serves the same table, users.ts:getUsers, gates on 'settings.users'.
  //
  // Internal-principal, not 'settings.users': the legitimate caller is the sales page,
  // which every internal role reaches. Pinning the reached model (below, in the
  // inventory) is what stops the next edit from widening WHAT it returns.
  await requireInternalUser()
  const rows = await db.user.findMany({
    // Internal staff only: a supplier-portal user is never a sales representative.
    where: { active: true, role: { in: INTERNAL_USER_ROLES } },
    select: { id: true, name: true, email: true },
    orderBy: { name: 'asc' },
  })
  return rows.map((u) => ({ id: u.id, name: u.name ?? u.email, email: u.email }))
}

/**
 * The settings whose save needs a recent sign-in, like the backup target: the TrackShip key (a credential) and activity-log retention
 * (it decides how long the record of what was done survives). An empty key over no stored key changes nothing.
 */
async function needsFreshSignIn(entries: Array<[string, string]>): Promise<boolean> {
  if (entries.some(([key]) => key.startsWith('activity_log_retention_'))) return true
  const trackshipKey = entries.find(([key]) => key === 'trackship_api_key')
  if (!trackshipKey) return false
  return trackshipKey[1] !== '' || Boolean(await getSettingValue('trackship_api_key'))
}

/**
 * Write ONE generic setting. Sugar over `setSettings`, which is where the contract lives.
 *
 * NOTE THE RETURN TYPE. It used to be `Promise<void>`, and that was the defect: the action
 * committed its upsert and then awaited `logActivity` and `revalidatePath`, so a failure in either
 * REJECTED a call whose write was already durable. Every one of the fourteen screens behind this
 * action has an outer `catch` that renders a rejection as a failed save. See `setSettings`.
 */
export async function setSetting(key: string, value: string): Promise<SettingSaveResult> {
  // The allowlist is asserted HERE TOO, not left to the delegation (Codex r19 HIGH, r20 HIGH).
  // `setSettings` runs the same check and this call would reach it — today. Both are exported
  // server actions, i.e. two separately addressable endpoints, and an endpoint whose authorization
  // depends on where it happens to forward to is one refactor away from having none. The cost is
  // one duplicated line; `tests/settings/writable-setting-keys.test.ts` proves each route refuses
  // on its own, for every family.
  assertWritableSettingKeys([key])
  return setSettings({ [key]: value })
}

/**
 * WRITE A GROUP OF SETTINGS ATOMICALLY, AND NEVER REJECT AFTER THE COMMIT
 * (o3d-osl8 round 9, finding 1).
 *
 * Two defects, both of them the same shape rounds 7 and 8 fixed at whichever sites were being
 * looked at that round, surviving here because a per-screen sweep cannot be complete:
 *
 *   1. A COMMITTED WRITE REPORTED AS A FAILED SAVE. `setSetting` committed, then awaited
 *      `logActivity` and `revalidatePath`. Either can reject — the activity-log write is a database
 *      round-trip — and the rejection escaped as a rejected server action. The Public App URL panel
 *      prints "Failed to save app URL", the Company onboarding step prints "Failed to save" AND
 *      refuses to advance, the scheduled-jobs editor prints "An error occurred": three claims that
 *      the value is not stored, over a value that is. The post-commit steps are now inside
 *      `runPostCommit`, which classifies instead of rejecting (and rethrows Next's control-flow
 *      throws first — round 9, finding 4).
 *
 *   2. AN ARBITRARY COMMITTED SUBSET. Seven screens saved several keys as `Promise.all(...)` of
 *      independent `setSetting` calls. `Promise.all` rejects on the first failure while the others
 *      keep running, so a failed save left some rows written and some not, with the screen showing
 *      one red error and no way to tell which. All the keys of one save now go in ONE transaction.
 *
 * WHAT THIS CONTRACT COVERS AND WHAT IT CANNOT. It covers every post-commit step of THIS writer, for
 * every caller, including callers that ignore the result — that is why the fix is here and not at
 * the call sites. It does NOT cover:
 *   • work a CALLER does after awaiting this action. A screen that commits here and then awaits
 *     something else has its own post-commit tail, and it must classify it (the two that do —
 *     `savePublicAppUrl` and `saveCronJobSettings` — are server actions for exactly that reason).
 *   • other settings writers. `lib/maintenance-mode.ts` and `lib/currencies/fx-refresh.ts` have
 *     private `setSetting` helpers of their own; they are not user-facing saves and report nothing
 *     to a screen, but they are not covered by this and are listed here rather than left implied.
 *   • the screens that DISCARD the returned `post-commit-failed`. Their save is honest — the value
 *     is stored and they say so — but the missing audit row or stale cache is not surfaced. Only
 *     the three screens that own a warning slot render it.
 */
export async function setSettings(values: Record<string, string>): Promise<SettingSaveResult> {
  const session = await requirePermission('settings.company')

  assertWritableSettingKeys(Object.keys(values))
  // getSetting hands a sensitive key back masked, so a form that round-trips it posts the mask. That
  // means "unchanged", never "set the credential to this".
  const entries = Object.entries(values).filter(([key, value]) => !(SENSITIVE_SETTING_KEYS.has(key) && isMaskedSecret(value)))
  if (entries.length === 0) return { status: 'saved' }

  // ONLY ALLOWLISTED PREFERENCE KEYS ARE WRITTEN, AND THE CHECK IS BEFORE THE COMMIT
  // (Codex r19 HIGH; the shape corrected r20 HIGH).
  //
  // This was, until r19, a hand-written loop over the integration plugin flags alone. r19 replaced
  // it with a DENYLIST of the system-managed families — and that was still the wrong shape, because
  // a denylist over a growing key space is only as complete as the last search for keys. It was
  // already incomplete when it was written: `MACHINE_MANAGED_SYNC_KEYS` in `app/actions/wc-sync.ts`
  // was not in it, so `wc_initial_import_completed` — the completion flag THIS BRANCH had just made
  // refusal-blocking — and the WooCommerce sync cursors were writable by any principal holding
  // `settings.company`, as were the `wc_url`/`wc_consumer_*` credential rows that `saveWcCredentials`
  // guards with validation, a fresh-auth gate, a lock and a version bump.
  //
  // So the rule is inverted. `lib/domain/settings/writable-setting-keys.ts` enumerates the ordinary
  // operator preferences the settings screens offer, and EVERYTHING ELSE IS REFUSED — including a
  // key nobody has thought about yet, which is the case the denylist could never cover. THROWN, not
  // returned: no screen offers an unlisted key, so reaching here is a call-site bug or a
  // hand-invoked action, not an outcome an operator can act on — and it happens before the
  // transaction, so nothing is committed.
  assertWritableSettingKeys(entries.map(([key]) => key))

  if (await needsFreshSignIn(entries)) {
    const stale = freshAuthRefusal(session)
    if (stale) return { status: 'refused', ...stale }
  }

  // CUSTOMER E-MAIL FOR STOREFRONT ORDERS: turning it ON is a transition that is REFUSED until step W is live and WooCommerce's native e-mails are off
  // (interlock), and it records WHEN it was turned on in the same transaction (the anchor of every history guard). Turning it off, or saving it unchanged, is neither.
  const storefrontEmailEntry = entries.find(([key]) => key === STOREFRONT_CUSTOMER_EMAIL_SETTING_KEY)
  let stampStorefrontEmailOn = false
  // Turning it OFF clears the stamp (below): a later switch-on by a direct write must not inherit an earlier cycle's instant.
  const clearStorefrontEmailStamp = storefrontEmailEntry !== undefined && storefrontEmailEntry[1] !== 'true'
  if (storefrontEmailEntry && storefrontEmailEntry[1] === 'true') {
    const current = await db.setting.findUnique({ where: { key: STOREFRONT_CUSTOMER_EMAIL_SETTING_KEY }, select: { value: true } })
    if (current?.value !== 'true') {
      const { storefrontEmailSwitchOnRefusal } = await import('@/lib/domain/storefront-customer-email/switch-on-interlock')
      const refusal = await storefrontEmailSwitchOnRefusal()
      if (refusal) return { status: 'refused', error: refusal }
      stampStorefrontEmailOn = true
    }
  }

  await db.$transaction(async (tx) => {
    if (clearStorefrontEmailStamp) await tx.setting.deleteMany({ where: { key: STOREFRONT_CUSTOMER_EMAIL_ENABLED_AT_KEY } })
    if (stampStorefrontEmailOn) {
      const at = new Date().toISOString()
      await tx.setting.upsert({ where: { key: STOREFRONT_CUSTOMER_EMAIL_ENABLED_AT_KEY }, create: { key: STOREFRONT_CUSTOMER_EMAIL_ENABLED_AT_KEY, value: at }, update: { value: at } })
    }
    for (const [key, value] of entries) {
      await tx.setting.upsert({
        where: { key },
        create: { key, value: serializeSettingValue(key, value) },
        update: { value: serializeSettingValue(key, value) },
      })
    }
  })

  // EVERYTHING BELOW IS POST-COMMIT.
  const outcome = await runPostCommit(async () => {
    await logActivity({
      entityType: 'SETTING',
      tag: 'settings',
      action: 'updated',
      description: `Updated setting${entries.length > 1 ? 's' : ''}: ${entries.map(([key]) => key).join(', ')}`,
    })
    revalidatePath('/settings', 'layout')
  }, 'Failed to record the settings change')

  if (outcome.status === 'failed') return { status: 'post-commit-failed', step: 'local', error: outcome.error }
  return { status: 'saved' }
}

/**
 * SAVE THE PUBLIC APP URL AND RECONCILE THE CRONTAB, SERVER-SIDE (o3d-osl8 round 9, finding 1).
 *
 * Previously the Settings panel and the onboarding Company step each did this by hand: `setSetting`
 * (which could reject after committing), then a second round-trip to `syncCrontab` (which re-runs a
 * permission gate that answers by throwing `NEXT_REDIRECT`), then a client-side classification of
 * the two. Three chances for the same defect, in two places, with the rule copied.
 *
 * One action: validate, commit, then run every post-commit step inside the guard. The screens only
 * render the returned outcome.
 */
export async function savePublicAppUrl(value: string): Promise<SettingSaveResult> {
  // Fresh sign-in: this address goes into password-reset links and the scheduled-job calls.
  const stale = freshAuthRefusal(await requirePermission('settings.company'))
  if (stale) return { status: 'refused', ...stale }

  // BEFORE the write, so a refusal genuinely means nothing was stored. The client validates with
  // the same function for immediate feedback; this is the gate.
  const normalized = normalizePublicAppUrl(value)
  if (!normalized.ok) return { status: 'refused', error: normalized.error }

  const key = 'public_app_url'
  await db.setting.upsert({
    where: { key },
    create: { key, value: serializeSettingValue(key, normalized.url) },
    update: { value: serializeSettingValue(key, normalized.url) },
  })

  const local = await runPostCommit(async () => {
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: `Updated setting: ${key}` })
    revalidatePath('/settings', 'layout')
  }, 'Failed to record the settings change')

  // The crontab embeds the public app URL in every managed job line, so it is genuinely stale until
  // this runs — and it is the step with a named operator recovery, which is why it reports
  // separately from the local steps above. IT RUNS EVEN IF THE LOCAL STEP FAILED (Codex r20 HIGH):
  // returning early here left every managed job line pointing at the previous URL while the warning
  // talked about an audit row. Cross-ported from saveBackupScheduleSettings, which had the same
  // shape and the worse consequence.
  // The crontab write and the audit row it owes afterwards are DIFFERENT facts, and the
  // reconciliation reports them separately (Codex r20 MEDIUM). Folding the follow-up into the
  // local outcome is what stops a screen sending an operator to re-apply a crontab that is
  // already correct.
  let schedulerFollowUpError: string | null = null
  const scheduler = await runPostCommit(async () => {
    const result = await reconcileCrontab()
    schedulerFollowUpError = result.followUpError ?? null
    return result
  }, 'Failed to apply Public App URL changes.')

  return combinePostCommitOutcomes({ local, scheduler, schedulerFollowUpError })
}

/**
 * SAVE THE BACKUP SCHEDULE, INCLUDING THE ROW THE SCHEDULER ACTUALLY READS (Codex r20 HIGH).
 *
 * This panel used to save through the generic `setSettings`, and that made its enable switch a
 * control that could do nothing. Two things read "are scheduled backups on?", and they are not the
 * same row:
 *
 *   • THE CRONTAB decides whether the job is invoked at all. `buildOtiCrontabBlock` reads
 *     `cron_backup_enabled` and falls back to the registry's `legacyEnabledKey`
 *     (`backup_schedule_enabled`) ONLY while the canonical row is absent. So the moment anyone
 *     touches the Scheduled Jobs editor, this screen's switch stops reaching the crontab entirely.
 *   • THE ROUTE decides whether an invocation does anything. `/api/cron/backup` skips unless
 *     `backup_schedule_enabled` is 'true'.
 *
 * And a generic settings save never reconciles the crontab, so even on an instance where the legacy
 * fallback was still live, switching backups on stored 'true' and installed no cron line — the
 * screen said Saved and no backup was ever taken.
 *
 * So this action writes BOTH rows, in one transaction, and reconciles the crontab as a post-commit
 * step it classifies rather than rejects — the shape `savePublicAppUrl` already uses for the same
 * reason. Writing both is deliberate and not belt-and-braces: they gate different things, and the
 * defect is precisely that they could disagree. The `legacyEnabledKey` fallback survives for
 * instances that have never written the canonical row; `saveCronJobSettings` mirrors in the other
 * direction so the editor cannot leave this row stale either.
 *
 * NOTE THE VALIDATION. The generic writer stored whatever the inputs contained; a blank or negative
 * retention silently became `parseInt('') || 30` at purge time. These are refused BEFORE the write,
 * so a refusal means the stored schedule still stands.
 */
export async function saveBackupScheduleSettings(input: BackupScheduleInput): Promise<SettingSaveResult> {
  await requirePermission('settings.company')

  // The SAME function the screen validates with, so a value that slips past the client is refused
  // here rather than stored.
  const validated = validateBackupScheduleInput(input)
  if (!validated.ok) return { status: 'refused', error: validated.error }
  const { retentionDays, maxCount, autoUpload } = validated

  const enabled = input.enabled ? 'true' : 'false'
  const entries: Array<[string, string]> = [
    // The row the CRONTAB reads. Canonical: once it exists the legacy fallback is never consulted.
    ['cron_backup_enabled', enabled],
    // The row the ROUTE reads. Kept equal to the canonical one, because a disagreement is either a
    // cron line that runs a no-op or a backup nothing invokes.
    ['backup_schedule_enabled', enabled],
    ['backup_retention_days', String(retentionDays)],
    ['backup_max_count', String(maxCount)],
    ['backup_auto_upload', autoUpload],
  ]

  await db.$transaction(async (tx) => {
    for (const [key, value] of entries) {
      await tx.setting.upsert({
        where: { key },
        create: { key, value: serializeSettingValue(key, value) },
        update: { value: serializeSettingValue(key, value) },
      })
    }
  })

  // EVERYTHING BELOW IS POST-COMMIT — see setSettings — AND BOTH STEPS ALWAYS RUN (Codex r20 HIGH).
  //
  // This used to `return` on a failed local step, which skipped the reconciliation. Here that is the
  // worst possible skip: the enable switch IS a crontab line, so a transient activity-log failure
  // meant the operator switched backups on, the row committed, and NO scheduled invocation was ever
  // installed — reported as "the audit entry or a cache may lag", which was simply untrue.
  const local = await runPostCommit(async () => {
    await logActivity({
      entityType: 'SETTING',
      tag: 'settings',
      action: 'updated',
      description: `Updated settings: ${entries.map(([key]) => key).join(', ')}`,
    })
    revalidatePath('/settings', 'layout')
  }, 'Failed to record the settings change')

  // The crontab is genuinely stale until this runs, whatever happened above.
  // The crontab write and the audit row it owes afterwards are DIFFERENT facts, and the
  // reconciliation reports them separately (Codex r20 MEDIUM). Folding the follow-up into the
  // local outcome is what stops a screen sending an operator to re-apply a crontab that is
  // already correct.
  let schedulerFollowUpError: string | null = null
  const scheduler = await runPostCommit(async () => {
    const result = await reconcileCrontab()
    schedulerFollowUpError = result.followUpError ?? null
    return result
  }, 'Failed to apply the backup schedule change.')

  return combinePostCommitOutcomes({ local, scheduler, schedulerFollowUpError })
}

/** Not exported: nothing outside needs the name, and a 'use server' module's export surface is an RPC manifest. */
type IntegrationPluginStateInput = Partial<Record<IntegrationPluginId, boolean>>

/**
 * Write the integration plugin flags ATOMICALLY and under the accounting connector-selection lock
 * (o3d-osl8 round 5, finding 2).
 *
 * Both properties matter, for different readers:
 *   • ATOMIC — the plugins settings page previously issued one setSetting per flag, in parallel.
 *     A switch between two accounting connectors therefore passed through observable both-off and both-on
 *     states. getActiveConnector resolves xero-first and returns null when both are off, so a
 *     reader landing in that window sees a DIFFERENT active connector than either the before or
 *     the after — including "none", which is the state the orphan cancel treats as "specify a
 *     connector" and the banner reports as "no accounting connector is enabled".
 *   • LOCKED — cancelOrphanedAccountingSyncRows takes the same lock around its
 *     read-decide-update, so a switch cannot land inside that window at all. Its generation check
 *     is the backstop if a writer ever skips this path; this is what keeps the backstop from
 *     firing during ordinary use.
 *   • VALIDATED UNDER THE LOCK (round 6, finding 1) — the exclusivity rule is evaluated against
 *     state read THROUGH the transaction, after the lock and the `FOR UPDATE` row locks. Reading
 *     it beforehand made the check advisory only: two concurrent partial requests each saw both
 *     connectors off, enabled one apiece, and committed a both-enabled state.
 *
 * Only the keys PRESENT in `state` are written, so a caller cannot silently disable a plugin it
 * did not mean to mention.
 *
 * THE SAME THREE OUTCOMES AS THE WIZARD'S WRITER, from the same union and the same guard (round 8,
 * finding 2). Round 7 split "refused" from "committed but the scheduler is behind" in
 * saveOnboardingPluginState and cross-ported only the WARNING to this screen, leaving the
 * classification itself duplicated in a component's try/catch — where a thrown `syncCrontab` was
 * still rendered as a failed save over a committed write. The scheduler reconciliation moved in
 * here for that reason: it is a post-commit step of this write, so it belongs inside the same
 * post-commit guard rather than being a second server round-trip the caller has to classify.
 */
export async function saveIntegrationPluginState(
  state: IntegrationPluginStateInput,
): Promise<PluginSelectionSaveResult> {
  await requirePermission('settings.company')

  const entries = (Object.entries(state) as Array<[IntegrationPluginId, boolean | undefined]>)
    .filter((entry): entry is [IntegrationPluginId, boolean] => typeof entry[1] === 'boolean')
  if (entries.length === 0) return { status: 'saved' }

  // READ, VALIDATE AND WRITE IN ONE LOCKED TRANSACTION (o3d-osl8 round 6, finding 1).
  //
  // The exclusivity rule is checked against the RESULTING state, not just the payload, so a
  // PARTIAL write cannot turn both connectors on across two calls. That check is only worth
  // anything if the state it reads cannot move before the write lands — and it could: this used to
  // read through the pooled client BEFORE opening the locked transaction. Two concurrent partial
  // requests then both observed both connectors disabled, each enabled a different
  // connector, their writes serialized, and the result was BOTH ENABLED — an invalid state that
  // no later validation ever revisits and that getActiveConnector silently resolves Xero-first, so
  // nothing ever complains.
  //
  // The read now goes through the transaction client, after the lock and under a `FOR UPDATE` row
  // lock on the plugin rows (lockIntegrationPluginSelection), so the state validated IS the state
  // written against — for writers that take the lock and for writers that do not.
  const outcome = await db.$transaction(async (tx): Promise<{ conflict: string } | { committed: IntegrationPluginState }> => {
    const resulting = { ...(await lockIntegrationPluginSelection(tx)) }
    for (const [id, enabled] of entries) resulting[id] = enabled
    // EVERY RULE, IN ONE CALL (PR #680 (WMS connector removal) rounds 10 and 12). Exclusivity was two
    // hand-written pairs — accounting and shopping — and round 8's registry-derived toggles then
    // gave the WMS connectors a switch apiece with no rule over them. Enabling a second WMS beside
    // the first committed, reported success, and changed nothing: every routing site resolved the
    // active connector as "the first enabled one", so the warehouse the operator just selected was
    // never reached. The groups live in lib/integration-plugin-keys.ts and the WMS one is spread
    // from WMS_CONNECTOR_IDS, so a connector is under the rule the day it is registered. Round 12
    // adds the second rule — a connector registered `available: false` may not be switched on —
    // and the two are ONE function precisely so this writer and the wizard's cannot hold different
    // halves of the ruleset.
    const conflict = findIntegrationPluginWriteConflict(resulting)
    if (conflict) return { conflict }

    for (const [id, enabled] of entries) {
      const key = INTEGRATION_PLUGIN_SETTING_KEYS[id]
      await tx.setting.upsert({
        where: { key },
        create: { key, value: serializeSettingValue(key, String(enabled)) },
        update: { value: serializeSettingValue(key, String(enabled)) },
      })
    }
    return { committed: resulting }
  })

  // Returned rather than thrown: a refusal is an ordinary outcome the form displays, and throwing
  // would reach the client as an opaque digest. The transaction has already committed nothing.
  if ('conflict' in outcome) return { status: 'refused', error: outcome.conflict }

  // Post-commit, so no failure below may be reported as a rejected save — returned or thrown.
  return completePluginSelectionSave({
    committed: outcome.committed,
    postCommit: async () => {
      await logActivity({
        entityType: 'SETTING',
        tag: 'settings',
        action: 'updated',
        description: `Updated integration plugins: ${entries.map(([id, enabled]) => `${id}=${enabled}`).join(', ')}`,
        metadata: Object.fromEntries(entries),
      })
      revalidatePath('/settings', 'layout')
      // The RECONCILIATION, not the gated server action (round 9, finding 4): `syncCrontab` re-runs
      // `requirePermission`, which answers an invalidated or 2FA-unverified session by throwing
      // NEXT_REDIRECT — and round 8's post-commit guard swallowed that into a scheduler warning
      // instead of letting Next redirect. This caller has already run the identical gate above.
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

// ---------------------------------------------------------------------------
// Purchase Units
// ---------------------------------------------------------------------------

export type PurchaseUnitRow = {
  id: string
  name: string
  abbreviation: string
  conversionFactor: number
  stockUnitName: string
  active: boolean
}

export async function getPurchaseUnits(activeOnly = true): Promise<PurchaseUnitRow[]> {
  await requireInternalUser()
  const rows = await db.purchaseUnit.findMany({
    where: activeOnly ? { active: true } : undefined,
    // Pack sizes in size order (3, 10, 20, 100), not by name.
    orderBy: [{ stockUnitName: 'asc' }, { conversionFactor: 'asc' }, { name: 'asc' }],
    select: { id: true, name: true, abbreviation: true, conversionFactor: true, stockUnitName: true, active: true },
  })
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    abbreviation: r.abbreviation,
    conversionFactor: Number(r.conversionFactor),
    stockUnitName: r.stockUnitName,
    active: r.active,
  }))
}

/** Why the name cannot be used: another ACTIVE unit has it (trimmed, any letter case). The Qoblex copy and the order import pick a unit by its name. */
async function takenPurchaseUnitName(name: string, ownId: string | null): Promise<string | null> {
  const active = await db.purchaseUnit.findMany({ where: { active: true }, select: { id: true, name: true } })
  const taken = active.find((u) => u.id !== ownId && purchaseUnitNameKey(u.name) === purchaseUnitNameKey(name))
  return taken ? `Another active purchase unit is already named "${taken.name}". Use a different name, or change that unit.` : null
}

export async function createPurchaseUnit(input: {
  name: string
  abbreviation: string
  conversionFactor: number
  stockUnitName: string
}): Promise<{ success: boolean; error?: string; warning?: string }> {
  await requirePermission('settings.company')
  try {
    if (!input.name.trim()) return { success: false, error: 'Name is required' }
    if (!input.abbreviation.trim()) return { success: false, error: 'Abbreviation is required' }
    if (input.conversionFactor <= 0) return { success: false, error: 'Conversion factor must be greater than 0' }
    const taken = await takenPurchaseUnitName(input.name, null)
    if (taken) return { success: false, error: taken }
    await db.purchaseUnit.create({
      data: {
        name: input.name.trim(),
        abbreviation: input.abbreviation,
        conversionFactor: input.conversionFactor,
        stockUnitName: input.stockUnitName || 'pcs',
      },
    })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'created', description: `Created purchase unit: ${input.name}` })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the new purchase unit')
    if (postCommit.status === 'failed') return { success: true, warning: postCommit.error }
    return { success: true }
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'created', level: 'ERROR', description: `Failed to create purchase unit: ${input.name}` })
    return { success: false, error: String(e) }
  }
}

/** Returns unique stock unit names from all purchase units, plus "pcs" */
export async function getStockUnitOptions(): Promise<string[]> {
  await requireInternalUser()
  const rows = await db.purchaseUnit.findMany({
    where: { active: true },
    select: { stockUnitName: true },
    distinct: ['stockUnitName'],
    orderBy: { stockUnitName: 'asc' },
  })
  const names = new Set<string>(['pcs'])
  for (const r of rows) names.add(r.stockUnitName)
  return Array.from(names).sort()
}

export async function updatePurchaseUnit(id: string, input: {
  name?: string
  abbreviation?: string
  conversionFactor?: number
  stockUnitName?: string
  active?: boolean
}): Promise<{ success: boolean; error?: string; warning?: string }> {
  await requirePermission('settings.company')
  try {
    if (input.name !== undefined && !input.name.trim()) return { success: false, error: 'Name is required' }
    if (input.name !== undefined || input.active === true) {
      const current = await db.purchaseUnit.findUnique({ where: { id }, select: { name: true, active: true } })
      if (!current) return { success: false, error: 'Purchase unit not found' }
      const name = input.name ?? current.name
      // Saving a unit under the name it has already is not refused; taking a new name, or becoming active again, is checked.
      if (purchaseUnitNameKey(name) !== purchaseUnitNameKey(current.name) || (input.active === true && !current.active)) {
        const taken = await takenPurchaseUnitName(name, id)
        if (taken) return { success: false, error: taken }
      }
    }
    await db.purchaseUnit.update({
      where: { id },
      data: {
        ...(input.name !== undefined && { name: input.name.trim() }),
        ...(input.abbreviation !== undefined && { abbreviation: input.abbreviation }),
        ...(input.conversionFactor !== undefined && { conversionFactor: input.conversionFactor }),
        ...(input.stockUnitName !== undefined && { stockUnitName: input.stockUnitName }),
        ...(input.active !== undefined && { active: input.active }),
      },
    })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'updated', description: `Updated purchase unit: ${input.name ?? id}` })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the purchase unit change')
    if (postCommit.status === 'failed') return { success: true, warning: postCommit.error }
    return { success: true }
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'updated', level: 'ERROR', description: `Failed to update purchase unit: ${input.name ?? id}` })
    return { success: false, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Warehouses
// ---------------------------------------------------------------------------

export type WarehouseRow = {
  id: string
  code: string
  name: string
  type: string
  contactName: string | null
  email: string | null
  phone: string | null
  addressLine1: string | null
  addressLine2: string | null
  city: string | null
  postcode: string | null
  country: string
  availableForSale: boolean
  availableForPurchaseOrders: boolean
  syncToStore: boolean
  isDefault: boolean
  defaultReturnWarehouse: boolean
  active: boolean
}

const warehouseFields = {
  id: true,
  code: true,
  name: true,
  type: true,
  contactName: true,
  email: true,
  phone: true,
  addressLine1: true,
  addressLine2: true,
  city: true,
  postcode: true,
  country: true,
  availableForSale: true,
  availableForPurchaseOrders: true,
  syncToStore: true,
  isDefault: true,
  defaultReturnWarehouse: true,
  active: true,
} as const

/** The condition check on returns (switch return_condition_check_enabled, an ADMIN system switch): its state, and every quarantine warehouse not clean for it. */
export async function getReturnConditionCheckStatus(): Promise<{ enabled: boolean; issues: QuarantineWarehouseIssue[] }> {
  await requirePermission('settings.company')
  const [enabled, issues] = await Promise.all([readReturnConditionCheckEnabled(db), listQuarantineWarehouseIssues(db)])
  return { enabled, issues }
}

export async function getWarehousesForSettings(): Promise<WarehouseRow[]> {
  await requireInternalUser()
  return db.warehouse.findMany({
    orderBy: [{ isDefault: 'desc' }, { code: 'asc' }],
    select: warehouseFields,
  })
}

const warehouseSchema = z.object({
  code: z.string().min(1, 'Code is required').max(20),
  name: z.string().min(1, 'Name is required').max(100),
  type: z.enum(['STANDARD', 'QUARANTINE', 'RESTOCK']).default('STANDARD'),
  contactName: z.string().max(100).optional().or(z.literal('')),
  email: z.string().max(200).optional().or(z.literal('')),
  phone: z.string().max(50).optional().or(z.literal('')),
  addressLine1: z.string().max(200).optional().or(z.literal('')),
  addressLine2: z.string().max(200).optional().or(z.literal('')),
  city: z.string().max(100).optional().or(z.literal('')),
  postcode: z.string().max(20).optional().or(z.literal('')),
  country: z.string().max(100).default('GB'),
  availableForSale: z.boolean().default(true),
  availableForPurchaseOrders: z.boolean().default(true),
  syncToStore: z.boolean().default(false),
  isDefault: z.boolean().default(false),
  defaultReturnWarehouse: z.boolean().default(false),
  active: z.boolean().default(true),
})

export type WarehouseInput = z.infer<typeof warehouseSchema>

export async function createWarehouse(
  input: WarehouseInput
): Promise<{ success: boolean; item?: WarehouseRow; error?: string; warning?: string }> {
  const session = await requirePermission('settings.company')
  const parsed = warehouseSchema.safeParse(input)
  if (!parsed.success) {
    return { success: false, error: Object.values(parsed.error.flatten().fieldErrors).flat()[0] ?? 'Validation failed' }
  }
  const data = parsed.data
  const normalizedCountry = toIsoCountryCode(data.country)
  if (!normalizedCountry) {
    return { success: false, error: 'Select a valid country.' }
  }
  // Switch return_condition_check_enabled: a quarantine warehouse holds unsellable stock, so its sellable flags are refused.
  const quarantineRefusal = quarantineWarehouseSettingsRefusal({ enabled: await readReturnConditionCheckEnabled(db), ...data })
  if (quarantineRefusal) return { success: false, error: quarantineRefusal }
  try {
    /**
     * ONE TRANSACTION, NOT THREE COMMITS (o3d-osl8 round 11, finding 3).
     *
     * This action used to clear the existing default flag, clear the existing default-return flag,
     * and create the warehouse as three independent Prisma calls — three separate transactions.
     * A failure on the third (a concurrent duplicate `code`, any constraint) returned
     * `success: false` over two writes that were already durable, and left the tenant with NO
     * default warehouse and no default return warehouse. Round 10's post-commit guard could not see
     * that: it only starts after the final commit, so it changed WHERE the failure was reported
     * without changing what had already been written.
     *
     * The pre-read below cannot decide uniqueness on its own — two concurrent creates both see
     * "free" — so it exists for the MESSAGE, and the unique index on `code` is what enforces it.
     * Losing that race now aborts the transaction, so the default flags roll back with it, and the
     * catch turns the P2002 back into the same sentence the pre-read would have produced.
     */
    const existing = await db.warehouse.findUnique({ where: { code: data.code } })
    if (existing) return { success: false, error: `Warehouse code "${data.code}" already exists.` }

    const item = await db.$transaction(async (tx) => {
      // If setting as default, unset others
      if (data.isDefault) {
        await tx.warehouse.updateMany({ where: { isDefault: true }, data: { isDefault: false } })
      }
      // Exactly one default return warehouse: the others are cleared in this transaction, with an activity log row naming who did it.
      if (data.defaultReturnWarehouse) {
        await clearOtherDefaultReturnWarehouses(tx, { keepId: null, keepCode: data.code, userId: session.user.id, source: 'settings.createWarehouse' })
      }

      return tx.warehouse.create({
        data: {
          code: data.code,
          name: data.name,
          type: data.type,
          contactName: data.contactName || null,
          email: data.email || null,
          phone: data.phone || null,
          addressLine1: data.addressLine1 || null,
          addressLine2: data.addressLine2 || null,
          city: data.city || null,
          postcode: data.postcode || null,
          country: normalizedCountry,
          availableForSale: data.availableForSale,
          availableForPurchaseOrders: data.availableForPurchaseOrders,
          syncToStore: data.syncToStore,
          isDefault: data.isDefault,
          defaultReturnWarehouse: data.defaultReturnWarehouse,
          active: data.active,
        },
        select: warehouseFields,
      })
    })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: item.id, tag: 'settings', action: 'created', description: `Created warehouse: ${data.code} — ${data.name}` })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the new warehouse')
    if (postCommit.status === 'failed') return { success: true, item, warning: postCommit.error }
    return { success: true, item }
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'created', level: 'ERROR', description: `Failed to create warehouse: ${data.code}` })
    // The unique index, not the pre-read, is what decides this under concurrency — and reporting it
    // as a raw Prisma error would tell the operator nothing they can act on.
    if (uniqueViolationTargetsField(e, 'code')) return { success: false, error: `Warehouse code "${data.code}" already exists.` }
    if (isDefaultReturnWarehouseViolation(e)) return { success: false, error: DEFAULT_RETURN_WAREHOUSE_RACE_MESSAGE }
    return { success: false, error: String(e) }
  }
}

/** A refusal decided inside the warehouse write transaction (it rolls the transaction back and is returned as the operator's message). */
class WarehouseSettingsRefusal extends Error {}

/** Whether this warehouse's stock is part of the quantity sent to the store (the filter of `loadStorefrontStockWarehouses`). */
function countsTowardsStoreStock(warehouse: { syncToStore: boolean; active: boolean; type: string }, conditionCheck: boolean): boolean {
  return warehouse.syncToStore && warehouse.active && !(conditionCheck && isQuarantineWarehouseType(warehouse.type))
}

/** After a committed warehouse change. A failure leaves the daily reconcile to correct the store; it never fails the save. */
async function requestStoreStockPass(): Promise<void> {
  try {
    const { requestStockFullPass } = await import('@/lib/shopping')
    await requestStockFullPass()
  } catch (error) {
    unstable_rethrow(error)
    console.error('[warehouse] could not request a full storefront stock pass', error)
  }
}

export async function updateWarehouse(
  id: string,
  input: WarehouseInput
): Promise<{ success: boolean; item?: WarehouseRow; error?: string; warning?: string }> {
  const session = await requirePermission('settings.company')
  const parsed = warehouseSchema.safeParse(input)
  if (!parsed.success) {
    return { success: false, error: Object.values(parsed.error.flatten().fieldErrors).flat()[0] ?? 'Validation failed' }
  }
  const data = parsed.data
  const normalizedCountry = toIsoCountryCode(data.country)
  if (!normalizedCountry) {
    return { success: false, error: 'Select a valid country.' }
  }
  // Switch return_condition_check_enabled: a quarantine warehouse holds unsellable stock, so its sellable flags are refused (with the switch on).
  // The type change itself is checked inside the write transaction, under the warehouse row lock (below).
  const conditionCheck = await readReturnConditionCheckEnabled(db)
  const quarantineRefusal = quarantineWarehouseSettingsRefusal({ enabled: conditionCheck, ...data })
  if (quarantineRefusal) return { success: false, error: quarantineRefusal }
  try {
    // Enforce unique code (excluding self)
    const dup = await db.warehouse.findUnique({ where: { code: data.code } })
    if (dup && dup.id !== id) return { success: false, error: `Warehouse code "${data.code}" already exists.` }

    let leftWithoutDefaultReturn = false
    let storeStockChanged = false
    const item = await db.$transaction(async (tx) => {
      // THE TYPE CHANGE across the QUARANTINE boundary. An ordinary save (name, flags, address, the same type) takes no lock beyond what it
      // took before: the current type is only READ. Only a save that moves the warehouse into or out of QUARANTINE locks the row, with FOR NO
      // KEY UPDATE (it does not conflict with the FOR KEY SHARE every stock, allocation or shipment insert takes through its foreign key), and
      // re-reads the type under that lock. The allocation writers take FOR SHARE on the row while the switch is on, so an allocation and this
      // change serialise; other sellable work (a shipment, a production order, a transfer, a purchase order) is not locked out, so the census
      // below is a check at the moment of the change, not a guarantee against a write that commits just after it.
      //  - Into QUARANTINE (whatever the switch): refused while the warehouse still carries sellable work (a WMS binding, residual allocations,
      //    unshipped shipments, open production orders, transfers in transit into it, purchase orders still to be received there).
      //  - Out of QUARANTINE (switch on): refused while it holds stock, which would otherwise become sellable without a decision.
      // A sellable flag on a quarantine warehouse needs no lock: it is refused from the request alone, before this transaction.
      const crossesQuarantine = (type: string | undefined): boolean => type != null && isQuarantineWarehouseType(type) !== isQuarantineWarehouseType(data.type)
      const before = await tx.warehouse.findUnique({ where: { id }, select: { type: true, defaultReturnWarehouse: true, active: true, syncToStore: true } })
      const beforeFlags = before
      storeStockChanged = before != null && countsTowardsStoreStock(before, conditionCheck) !== countsTowardsStoreStock(data, conditionCheck)
      const goodsInRefusal = await goodsInWarehouseEditRefusal(tx, id, data)
      if (goodsInRefusal) throw new WarehouseSettingsRefusal(goodsInRefusal)
      if (crossesQuarantine(before?.type)) {
        await tx.$queryRaw`SELECT id FROM warehouses WHERE id = ${id} FOR NO KEY UPDATE`
        const current = await tx.warehouse.findUnique({ where: { id }, select: { type: true } })
        if (current && isQuarantineWarehouseType(data.type) && !isQuarantineWarehouseType(current.type)) {
          const typeRefusal = quarantineTypeChangeRefusal(await loadQuarantineBlockers(tx, id))
          if (typeRefusal) throw new WarehouseSettingsRefusal(typeRefusal)
        }
        if (current && conditionCheck && isQuarantineWarehouseType(current.type) && !isQuarantineWarehouseType(data.type)) {
          const held = await tx.stockLevel.aggregate({ where: { warehouseId: id, quantity: { gt: 0 } }, _sum: { quantity: true } })
          const leaveRefusal = quarantineLeaveRefusal(held._sum.quantity ?? 0)
          if (leaveRefusal) throw new WarehouseSettingsRefusal(leaveRefusal)
        }
      }
      // If setting as default, unset others
      if (data.isDefault) {
        await tx.warehouse.updateMany({ where: { isDefault: true, id: { not: id } }, data: { isDefault: false } })
      }
      // Exactly one default return warehouse: the others are cleared in this transaction, with an activity log row naming who did it.
      if (data.defaultReturnWarehouse) {
        await clearOtherDefaultReturnWarehouses(tx, { keepId: id, keepCode: data.code, userId: session.user.id, source: 'settings.updateWarehouse' })
      }

      // Unticking the flag or deactivating the default return warehouse leaves nobody to restock a refund into: say so at save time.
      if (beforeFlags?.defaultReturnWarehouse && beforeFlags.active && !(data.defaultReturnWarehouse && data.active)) {
        const stillOne = await tx.warehouse.count({ where: { id: { not: id }, defaultReturnWarehouse: true, active: true } })
        if (stillOne === 0) leftWithoutDefaultReturn = true
      }

      return tx.warehouse.update({
        where: { id },
        data: {
          code: data.code,
          name: data.name,
          type: data.type,
          contactName: data.contactName || null,
          email: data.email || null,
          phone: data.phone || null,
          addressLine1: data.addressLine1 || null,
          addressLine2: data.addressLine2 || null,
          city: data.city || null,
          postcode: data.postcode || null,
          country: normalizedCountry,
          availableForSale: data.availableForSale,
          availableForPurchaseOrders: data.availableForPurchaseOrders,
          syncToStore: data.syncToStore,
          isDefault: data.isDefault,
          defaultReturnWarehouse: data.defaultReturnWarehouse,
          active: data.active,
        },
        select: warehouseFields,
      })
    })
    if (storeStockChanged) await requestStoreStockPass()
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'updated', description: `Updated warehouse: ${data.code} — ${data.name}` })
      if (leftWithoutDefaultReturn) {
        await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'default_return_warehouse_none', level: 'WARNING', description: `Warehouse ${data.code} was the default return warehouse and no longer is (unticked or deactivated): no active default return warehouse is set, so a refund with returned quantities restocks nothing and reverses no cost of goods sold.` })
      }
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the warehouse change')
    const noDefaultWarning = leftWithoutDefaultReturn ? NO_DEFAULT_RETURN_WAREHOUSE_WARNING : undefined
    if (postCommit.status === 'failed') return { success: true, item, warning: [postCommit.error, noDefaultWarning].filter(Boolean).join(' ') }
    return noDefaultWarning ? { success: true, item, warning: noDefaultWarning } : { success: true, item }
  } catch (e) {
    unstable_rethrow(e)
    if (e instanceof WarehouseSettingsRefusal) return { success: false, error: e.message }
    await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'updated', level: 'ERROR', description: `Failed to update warehouse: ${data.code}` })
    if (uniqueViolationTargetsField(e, 'code')) return { success: false, error: `Warehouse code "${data.code}" already exists.` }
    if (isDefaultReturnWarehouseViolation(e)) return { success: false, error: DEFAULT_RETURN_WAREHOUSE_RACE_MESSAGE }
    return { success: false, error: String(e) }
  }
}

export async function deleteWarehouse(
  id: string
): Promise<{ success: boolean; deactivated?: boolean; error?: string; warning?: string }> {
  await requirePermission('settings.company')
  try {
    // Check for references that prevent hard delete
    const [stocks, movements, poCount, soCount, allocations] = await Promise.all([
      db.stockLevel.count({ where: { warehouseId: id } }),
      db.stockMovement.count({ where: { OR: [{ fromWarehouseId: id }, { toWarehouseId: id }] } }),
      db.purchaseOrder.count({ where: { destinationWarehouseId: id } }),
      db.salesOrder.count({ where: { shipFromWarehouseId: id } }),
      db.orderAllocation.count({ where: { warehouseId: id } }),
    ])

    const hasData = stocks + movements + poCount + soCount + allocations > 0

    const goodsInRefusal = await goodsInWarehouseEditRefusal(db, id, { code: 'This warehouse', active: false })
    if (goodsInRefusal) return { success: false, error: goodsInRefusal }

    if (hasData) {
      // Deactivate instead of delete
      const before = await db.warehouse.findUnique({ where: { id }, select: { syncToStore: true, active: true, type: true } })
      const countedForStore = before != null && countsTowardsStoreStock(before, await readReturnConditionCheckEnabled(db))
      await db.warehouse.update({ where: { id }, data: { active: false } })
      if (countedForStore) await requestStoreStockPass()
      // BOTH branches commit, so both have a post-commit tail. A rule that only looked after the
      // LAST commit in a function would have seen the delete branch and missed this one.
      const deactivatedPostCommit = await runPostCommit(async () => {
        await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'updated', description: 'Deactivated warehouse (has associated data)' })
        revalidatePath('/settings', 'layout')
      }, 'Failed to record the warehouse deactivation')
      if (deactivatedPostCommit.status === 'failed') {
        return { success: true, deactivated: true, warning: deactivatedPostCommit.error }
      }
      return { success: true, deactivated: true }
    }

    await db.warehouse.delete({ where: { id } })
    const postCommit = await runPostCommit(async () => {
      await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'deleted', description: 'Deleted warehouse' })
      revalidatePath('/settings', 'layout')
    }, 'Failed to record the warehouse deletion')
    if (postCommit.status === 'failed') return { success: true, warning: postCommit.error }
    return { success: true }
  } catch (e) {
    unstable_rethrow(e)
    await logActivity({ entityType: 'SETTING', entityId: id, tag: 'settings', action: 'deleted', level: 'ERROR', description: 'Failed to delete warehouse' })
    return { success: false, error: String(e) }
  }
}
