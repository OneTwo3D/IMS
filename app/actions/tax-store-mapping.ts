'use server'

import { revalidatePath } from 'next/cache'
import { ZodError } from 'zod'
import { db } from '@/lib/db'
import { requirePermission } from '@/lib/auth/server'
import { logActivityInTransaction } from '@/lib/activity-log'
import { fetchWcStoreTaxRates } from '@/lib/connectors/woocommerce/tax-rate-list'
import { resolveWritableTaxRateId, TaxRateNotUsableError } from '@/lib/tax/writable-tax-rate'
import { lockStorefrontMappingWrites, repointStorefrontTaxMapping, upsertStorefrontTaxMapping } from '@/lib/tax/storefront-mapping-write'
import {
  STORE_CONNECTOR,
  buildStoreRateRows,
  createStoreMappingSchema,
  deleteStoreMappingSchema,
  mappingTargetRefusal,
  repointStoreMappingSchema,
  type CreateStoreMappingInput,
  type StoreRateRow,
} from '@/lib/tax/store-rate-mapping'

// ---------------------------------------------------------------------------
// Manual store-rate mapping: link a WooCommerce tax-rate id to an EXISTING IMS tax rate. Creates no IMS tax rate and writes nothing to WooCommerce
// (the store is only READ, to list its rates). Same permission as the other mapping writers in app/actions/wc-sync.ts: `sync`.
// ---------------------------------------------------------------------------

export type ImsRateOption = { id: string; name: string; ratePct: number; countryCode: string | null }

export type StoreMappingData = {
  rows: StoreRateRow[]
  imsRates: ImsRateOption[]
  /** Set when the store's rate list could not be read (or was cut short): the card then lists only the mappings IMS holds and lets the operator type a rate id. */
  storeError: string | null
}

export type StoreMappingResult = { success: boolean; error?: string }

function userIdOf(session: unknown): string | null {
  return (session as { user?: { id?: string | null } } | null | undefined)?.user?.id ?? null
}

function failure(e: unknown): StoreMappingResult {
  if (e instanceof TaxRateNotUsableError) return { success: false, error: e.message }
  if (e instanceof ZodError) return { success: false, error: e.issues.map((i) => i.message).join('; ') }
  return { success: false, error: e instanceof Error ? e.message : 'The mapping could not be saved.' }
}

/** Store rates (read from the store) merged with the mappings IMS holds, and the IMS rates a mapping may point at. */
export async function getStoreTaxRateMappingData(): Promise<StoreMappingData> {
  await requirePermission('sync')
  const [store, mappings, rates] = await Promise.all([
    // A store read that throws must not lose the held mappings and IMS rate options: fall back to the error-shaped result (no detail from the failure is shown).
    fetchWcStoreTaxRates().catch(() => ({ rates: [], error: 'The WooCommerce tax rates could not be read (the store did not answer).' })),
    db.shoppingTaxRateMapping.findMany({ where: { connector: STORE_CONNECTOR }, include: { taxRate: { select: { name: true } } } }),
    db.taxRate.findMany({
      where: { active: true, replacedById: null, reverseCharge: false, usedFor: { not: 'PURCHASE' } },
      select: { id: true, name: true, rate: true, countryCode: true },
      orderBy: [{ name: 'asc' }],
    }),
  ])
  return {
    rows: buildStoreRateRows(store.rates, mappings.map((m) => ({
      id: m.id,
      externalTaxRateId: m.externalTaxRateId,
      externalName: m.externalName,
      externalCountry: m.externalCountry,
      externalRatePct: Number(m.externalRatePct),
      externalClass: m.externalClass,
      taxRateId: m.taxRateId,
      taxRateName: m.taxRate.name,
    }))),
    imsRates: rates.map((r) => ({ id: r.id, name: r.name, ratePct: Number(r.rate) * 100, countryCode: r.countryCode })),
    storeError: store.error,
  }
}

/** Creates the mapping of a store rate id that has none. Refuses an id that is already mapped (use the re-point) and an IMS rate that is missing, inactive, replaced or purchase-only. */
export async function createStoreTaxRateMapping(input: CreateStoreMappingInput): Promise<StoreMappingResult> {
  const session = await requirePermission('sync')
  try {
    const data = createStoreMappingSchema.parse(input)
    await db.$transaction(async (tx) => {
      // The shared mapping-write lock FIRST, then the rate rows (the one global order, tests/tax/storefront-mapping-lock-order-census.test.ts).
      await lockStorefrontMappingWrites(tx)
      const taxRateId = (await resolveWritableTaxRateId(tx, data.taxRateId)) ?? data.taxRateId
      const rate = await tx.taxRate.findUnique({ where: { id: taxRateId }, select: { id: true, name: true, active: true, replacedById: true, usedFor: true, reverseCharge: true } })
      const refusal = mappingTargetRefusal(rate)
      if (refusal !== null) throw new Error(refusal)
      // Insert-if-absent: a row that appears meanwhile is not touched. No store evidence is recorded (the operator named the rate; only an import from the live store proves the id exists there).
      const written = await upsertStorefrontTaxMapping(
        tx,
        { connector: STORE_CONNECTOR, externalTaxRateId: data.externalTaxRateId },
        { externalName: data.externalName, externalCountry: data.externalCountry, externalRatePct: data.externalRatePct.toFixed(4), externalClass: data.externalClass, taxRateId },
        'absent',
        null,
      )
      if (!written.applied) throw new Error(`Store tax rate ${data.externalTaxRateId} is already mapped. Change its IMS rate instead.`)
      await logActivityInTransaction(tx, {
        userId: userIdOf(session),
        entityType: 'SETTING',
        tag: 'sync',
        action: 'storefront_tax_mapping_created',
        description: `WooCommerce tax rate ${data.externalTaxRateId} "${data.externalName}" mapped to IMS tax rate "${rate!.name}" by hand`,
        metadata: { externalTaxRateId: data.externalTaxRateId, externalName: data.externalName, toTaxRateId: taxRateId, via: 'store-rate-mapping-card' },
      })
    })
    revalidatePath('/sync')
    return { success: true }
  } catch (e) {
    return failure(e)
  }
}

/** Points an existing mapping at another IMS rate (same checks as the create). The ownership stamp, if any, ends with the change (lib/tax/storefront-mapping-write.ts). */
export async function repointStoreTaxRateMapping(input: { externalTaxRateId: string; taxRateId: string }): Promise<StoreMappingResult> {
  const session = await requirePermission('sync')
  try {
    const data = repointStoreMappingSchema.parse(input)
    await db.$transaction(async (tx) => {
      await lockStorefrontMappingWrites(tx)
      const taxRateId = (await resolveWritableTaxRateId(tx, data.taxRateId)) ?? data.taxRateId
      const rate = await tx.taxRate.findUnique({ where: { id: taxRateId }, select: { id: true, name: true, active: true, replacedById: true, usedFor: true, reverseCharge: true } })
      const refusal = mappingTargetRefusal(rate)
      if (refusal !== null) throw new Error(refusal)
      const before = (await tx.$queryRaw<Array<{ taxRateId: string }>>`SELECT "taxRateId" FROM shopping_tax_rate_mappings WHERE connector = 'woocommerce' AND "externalTaxRateId" = ${data.externalTaxRateId} FOR UPDATE`)[0] ?? null
      if (before === null) throw new Error(`Store tax rate ${data.externalTaxRateId} has no mapping yet. Create one instead.`)
      if (before.taxRateId === taxRateId) return
      await repointStorefrontTaxMapping(tx, { connector: STORE_CONNECTOR, externalTaxRateId: data.externalTaxRateId }, taxRateId)
      await logActivityInTransaction(tx, {
        userId: userIdOf(session),
        entityType: 'SETTING',
        tag: 'sync',
        action: 'storefront_tax_mapping_repointed',
        description: `WooCommerce tax rate ${data.externalTaxRateId} re-pointed to IMS tax rate "${rate!.name}" from the store-rate mapping card; the mapping is unadopted until the adoption step`,
        metadata: { externalTaxRateId: data.externalTaxRateId, fromTaxRateId: before.taxRateId, toTaxRateId: taxRateId, via: 'store-rate-mapping-card' },
      })
    })
    revalidatePath('/sync')
    return { success: true }
  } catch (e) {
    return failure(e)
  }
}

/** Removes a mapping row. The IMS tax rate is left alone. */
export async function deleteStoreTaxRateMapping(input: { id: string }): Promise<StoreMappingResult> {
  const session = await requirePermission('sync')
  try {
    const data = deleteStoreMappingSchema.parse(input)
    await db.$transaction(async (tx) => {
      // Under the shared apply lock: a mapping must not vanish between a running tax-rate apply's last ownership check and its send.
      await lockStorefrontMappingWrites(tx)
      const row = await tx.shoppingTaxRateMapping.findUnique({ where: { id: data.id }, select: { id: true, connector: true, externalTaxRateId: true, externalName: true, taxRateId: true } })
      if (row === null || row.connector !== STORE_CONNECTOR) throw new Error('That mapping no longer exists.')
      await tx.shoppingTaxRateMapping.delete({ where: { id: row.id } })
      await logActivityInTransaction(tx, {
        userId: userIdOf(session),
        entityType: 'SETTING',
        tag: 'sync',
        action: 'storefront_tax_mapping_removed',
        description: `Mapping of WooCommerce tax rate ${row.externalTaxRateId} "${row.externalName}" removed from the store-rate mapping card`,
        metadata: { externalTaxRateId: row.externalTaxRateId, fromTaxRateId: row.taxRateId, via: 'store-rate-mapping-card' },
      })
    })
    revalidatePath('/sync')
    return { success: true }
  } catch (e) {
    return failure(e)
  }
}
