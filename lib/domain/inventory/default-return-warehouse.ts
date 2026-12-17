/**
 * THE DEFAULT RETURN WAREHOUSE: exactly one, chosen on purpose.
 *
 * A WooCommerce refund that returns quantities books the returned units into the warehouse flagged `defaultReturnWarehouse` (and active).
 * With more than one flagged, which one a refund used was arbitrary (`findFirst`); with none, a refund with quantities restocked nothing and
 * reversed no shipped COGS. This module is the one place that knows the rule:
 *
 *  - AT MOST ONE warehouse carries the flag. The database enforces it (partial unique index `warehouses_default_return_warehouse_key`);
 *    every code path that sets the flag clears the others in the SAME transaction through `clearOtherDefaultReturnWarehouses`, which writes
 *    an activity log row naming who and which warehouses were cleared.
 *  - The go-live readiness check asks `evaluateDefaultReturnWarehouse` for exactly one ACTIVE flagged warehouse, and whether its type is
 *    one a return belongs in (QUARANTINE: goods wait there for inspection; RESTOCK: goods go straight back on the shelf).
 *
 * Owner decision (2026-12-15): THE default return warehouse is the quarantine warehouse. A refund restocks into quarantine first and moving
 * the units on to Restock is the later inspection step. Pure parts first, then the readers and writers.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { isQuarantineWarehouseType, quarantineWarehouseSettingsRefusal, readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'
import { uniqueConstraintFields } from '@/lib/db/prisma-unique-violation'
import { logActivityInTransaction } from '@/lib/activity-log'

/** The name of the partial unique index (migration 20261215150000). */
export const DEFAULT_RETURN_WAREHOUSE_INDEX = 'warehouses_default_return_warehouse_key'

export const NO_DEFAULT_RETURN_WAREHOUSE_WARNING = 'Saved, but no active warehouse is the default return warehouse now: a refund with returned quantities will restock nothing and reverse no cost of goods sold until one is set. Tick "Default return warehouse" on the warehouse returns belong in.'

export const DEFAULT_RETURN_WAREHOUSE_RACE_MESSAGE = 'Another change made a different warehouse the default return warehouse at the same moment. Reload the page and set it again.'

/** Did this error come from the partial unique index (two saves racing to be the default return warehouse)? */
export function isDefaultReturnWarehouseViolation(error: unknown): boolean {
  const names = uniqueConstraintFields(error)
  if (!names) return false
  return names.some((name) => name === DEFAULT_RETURN_WAREHOUSE_INDEX || name === 'defaultReturnWarehouse')
}

export type DefaultReturnWarehouseRow = {
  id: string
  code: string
  name?: string | null
  type: string
  active: boolean
  /** The flags allocation (availableForSale) and the storefront stock push (syncToStore) read. Absent: not judged. */
  availableForSale?: boolean
  syncToStore?: boolean
}

export type DefaultReturnWarehouseVerdict =
  | { status: 'none'; message: string }
  | { status: 'multiple'; message: string; codes: string[] }
  | { status: 'inactive'; message: string; code: string }
  | { status: 'ok'; warehouse: DefaultReturnWarehouseRow; typeWarning: string | null; /** Sellable flags the default return warehouse carries: allocation and the storefront stock push would use the returned (unproven) units. */ sellableMessage: string | null; /** A quarantine default and the condition-check switch cannot both hold. */ conflictWarning: string | null; message: string }

/** Is this a type a return may sensibly be booked into? QUARANTINE (inspect first) or RESTOCK (straight back on the shelf). */
export function isReturnFriendlyWarehouseType(type: string): boolean {
  return isQuarantineWarehouseType(type) || type === 'RESTOCK'
}

/**
 * Pure. `flagged` is every warehouse that carries the default-return flag, active or not. The verdict is `ok` only for exactly one ACTIVE
 * flagged warehouse; a type outside QUARANTINE and RESTOCK is a warning on an otherwise ok verdict.
 */
export function evaluateDefaultReturnWarehouse(flagged: readonly DefaultReturnWarehouseRow[], options: { conditionCheckEnabled?: boolean } = {}): DefaultReturnWarehouseVerdict {
  const codes = flagged.map((w) => w.code).sort()
  if (flagged.length === 0) {
    return {
      status: 'none',
      message: 'No warehouse is flagged as the default return warehouse, so a refund with returned quantities restocks nothing and reverses no cost of goods sold. Open Settings > Warehouses, edit the warehouse returns belong in (the quarantine warehouse) and tick "Default return warehouse".',
    }
  }
  if (flagged.length > 1) {
    return {
      status: 'multiple',
      codes,
      message: `${flagged.length} warehouses are flagged as the default return warehouse (${codes.join(', ')}); there must be exactly one. Open Settings > Warehouses, edit the one returns belong in and save it with "Default return warehouse" ticked: saving clears the flag on the others.`,
    }
  }
  const only = flagged[0]!
  if (!only.active) {
    return {
      status: 'inactive',
      code: only.code,
      message: `The default return warehouse (${only.code}) is inactive, so a refund with returned quantities restocks nothing and reverses no cost of goods sold. Reactivate it, or flag an active warehouse instead.`,
    }
  }
  return {
    status: 'ok',
    warehouse: only,
    typeWarning: isReturnFriendlyWarehouseType(only.type)
      ? null
      : `The default return warehouse (${only.code}) has type ${only.type}. Returned goods are meant to land in a QUARANTINE warehouse (inspected first) or a RESTOCK warehouse; a refund booked into any other type does not count as physically returned.`,
    sellableMessage: (only.availableForSale || only.syncToStore)
      ? `The default return warehouse (${only.code}) is ${[only.availableForSale ? 'available for sale' : null, only.syncToStore ? 'synced to the store' : null].filter(Boolean).join(' and ')}, so stock a refund books into it (a refund quantity alone is not proof of a return) can be allocated to orders and pushed to the storefront. Untick ${[only.availableForSale ? '"Available for sale"' : null, only.syncToStore ? '"Sync to store"' : null].filter(Boolean).join(' and ')} on it in Settings > Warehouses.`
      : null,
    conflictWarning: isQuarantineWarehouseType(only.type)
      ? (options.conditionCheckEnabled
        ? `The return condition check (return_condition_check_enabled) is ON and the default return warehouse (${only.code}) is a quarantine warehouse. The switch refuses a quarantine warehouse that carries the Default return warehouse flag, so the two settings conflict: storefront refunds land in quarantine with no condition asked.`
        : `The default return warehouse (${only.code}) is a quarantine warehouse, so return_condition_check_enabled cannot be turned on while it is (the switch refuses a quarantine warehouse flagged as the default return warehouse). Keep the switch off, or move the default to a Restock warehouse before turning it on.`)
      : null,
    message: `The default return warehouse is ${only.code} (${only.type}).`,
  }
}

type WarehouseReader = Pick<Prisma.TransactionClient, 'warehouse'>

/** Every warehouse carrying the flag, active or not. */
export async function readDefaultReturnWarehouses(client: WarehouseReader): Promise<DefaultReturnWarehouseRow[]> {
  return client.warehouse.findMany({
    where: { defaultReturnWarehouse: true },
    select: { id: true, code: true, name: true, type: true, active: true, availableForSale: true, syncToStore: true },
    orderBy: { code: 'asc' },
  })
}

/**
 * Clear the flag on every warehouse except `keepId` (null: on all of them), INSIDE the caller's transaction, and write one activity log row
 * when it cleared any: who (the operator), which warehouses, and why. Returns the codes cleared. Call it BEFORE the statement that sets the
 * flag on the kept warehouse, so the partial unique index never sees two flagged rows.
 */
export async function clearOtherDefaultReturnWarehouses(
  tx: Pick<Prisma.TransactionClient, 'warehouse' | 'activityLog'>,
  params: { keepId: string | null; keepCode: string; userId: string | null; source: string },
): Promise<string[]> {
  const others = await tx.warehouse.findMany({
    where: { defaultReturnWarehouse: true, ...(params.keepId ? { id: { not: params.keepId } } : {}) },
    select: { id: true, code: true },
    orderBy: { code: 'asc' },
  })
  if (others.length === 0) return []
  await tx.warehouse.updateMany({ where: { id: { in: others.map((w) => w.id) } }, data: { defaultReturnWarehouse: false } })
  const codes = others.map((w) => w.code)
  await logActivityInTransaction(tx, {
    userId: params.userId,
    entityType: 'SETTING',
    entityId: params.keepId,
    action: 'default_return_warehouse_cleared',
    tag: 'settings',
    description: `Default return warehouse set to ${params.keepCode}; the flag was cleared on ${codes.join(', ')} (there is exactly one).`,
    metadata: { source: params.source, keptCode: params.keepCode, clearedCodes: codes },
  })
  return codes
}

export type SetDefaultReturnWarehouseResult =
  | { ok: true; changed: boolean; code: string; type: string; clearedCodes: string[]; warning: string | null }
  | { ok: false; error: string }

/**
 * Make the warehouse with this code THE default return warehouse: one transaction that checks it, clears the flag everywhere else, sets it,
 * and writes the activity log rows. `dryRun` reads and reports what would happen and writes nothing. Used by the operator script; the settings
 * page does the same two steps inside its own warehouse save.
 */
export async function setDefaultReturnWarehouse(
  db: { $transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T> },
  params: { code: string; userId: string | null; source: string; dryRun: boolean; quarantineSwitchRefusal?: (warehouse: { type: string; availableForSale: boolean; syncToStore: boolean; isDefault: boolean; availableForPurchaseOrders: boolean }) => Promise<string | null> },
): Promise<SetDefaultReturnWarehouseResult> {
  const run = async (tx: Prisma.TransactionClient): Promise<SetDefaultReturnWarehouseResult> => {
    const target = await tx.warehouse.findFirst({
      where: { code: { equals: params.code, mode: 'insensitive' } },
      select: { id: true, code: true, type: true, active: true, defaultReturnWarehouse: true, availableForSale: true, syncToStore: true, isDefault: true, availableForPurchaseOrders: true },
    })
    if (!target) return { ok: false, error: `No warehouse has the code ${params.code}.` }
    if (!target.active) return { ok: false, error: `Warehouse ${target.code} is inactive; a default return warehouse must be active.` }
    // With the return condition check switch on, a quarantine warehouse may not carry sellable flags (the default return flag among them): the same refusal the settings page gives.
    const refusal = quarantineWarehouseSettingsRefusal({ enabled: await readReturnConditionCheckEnabled(tx), ...target, defaultReturnWarehouse: true })
    if (refusal) return { ok: false, error: refusal }
    const typeVerdict = evaluateDefaultReturnWarehouse([{ id: target.id, code: target.code, type: target.type, active: true }])
    const warning = typeVerdict.status === 'ok' ? typeVerdict.typeWarning : null
    const others = (await readDefaultReturnWarehouses(tx)).filter((w) => w.id !== target.id)
    const clearedCodes = others.map((w) => w.code)
    const changed = !target.defaultReturnWarehouse || others.length > 0
    if (params.dryRun || !changed) return { ok: true, changed, code: target.code, type: target.type, clearedCodes, warning }
    await clearOtherDefaultReturnWarehouses(tx, { keepId: target.id, keepCode: target.code, userId: params.userId, source: params.source })
    if (!target.defaultReturnWarehouse) {
      await tx.warehouse.update({ where: { id: target.id }, data: { defaultReturnWarehouse: true } })
    }
    await logActivityInTransaction(tx, {
      userId: params.userId,
      entityType: 'SETTING',
      entityId: target.id,
      action: 'default_return_warehouse_set',
      tag: 'settings',
      description: `Default return warehouse set to ${target.code} (${target.type})${clearedCodes.length > 0 ? `; flag cleared on ${clearedCodes.join(', ')}` : ''}.`,
      metadata: { source: params.source, code: target.code, type: target.type, clearedCodes },
    })
    return { ok: true, changed, code: target.code, type: target.type, clearedCodes, warning }
  }
  return db.$transaction(run)
}

/** The readiness view of the flag: the verdict over every flagged warehouse. */
export async function checkDefaultReturnWarehouse(client: WarehouseReader & { setting?: unknown }): Promise<DefaultReturnWarehouseVerdict> {
  return evaluateDefaultReturnWarehouse(await readDefaultReturnWarehouses(client), { conditionCheckEnabled: await readReturnConditionCheckEnabled(client) })
}
