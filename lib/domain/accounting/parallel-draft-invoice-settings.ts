import type { Prisma } from '@/app/generated/prisma/client'
import { getSettingValue, getSettingValues } from '@/lib/settings-store'
import {
  PARALLEL_DRAFT_PREFIX_KEY,
  PARALLEL_DRAFT_SWITCH_KEY,
  parallelDraftSwitchIsOn,
  resolveParallelDraftPrefix,
} from '@/lib/domain/accounting/parallel-draft-invoice'

/** The admin switch for IMS draft sales invoices beside Xeroom. OFF by default; unset, empty or anything but `true` is off. */
export async function isParallelDraftInvoiceEnabled(): Promise<boolean> {
  return parallelDraftSwitchIsOn(await getSettingValue(PARALLEL_DRAFT_SWITCH_KEY))
}

/**
 * The switch read INSIDE a transaction, with the setting row share-locked (`FOR SHARE`): a writer of the switch waits for this transaction's commit, so the answer cannot change between
 * this read and the writes the caller makes after it in the same transaction. (A switch that has never been stored has no row to lock; its first write is an INSERT that is not held back.
 * That reads as OFF here, and the only cost of an ON that lands in that instant is the one-comparison-draft cosmetic case the lock exists to narrow.)
 */
export async function isParallelDraftInvoiceEnabledLocked(tx: Prisma.TransactionClient): Promise<boolean> {
  await tx.$queryRaw`SELECT key FROM settings WHERE key = ${PARALLEL_DRAFT_SWITCH_KEY} FOR SHARE`
  const values = await getSettingValues([PARALLEL_DRAFT_SWITCH_KEY], tx)
  return parallelDraftSwitchIsOn(values.get(PARALLEL_DRAFT_SWITCH_KEY) ?? null)
}

/** The configured number prefix (default `IMS-`); a stored value that is not an allowed prefix reads as the default. */
export async function readParallelDraftPrefix(): Promise<string> {
  return resolveParallelDraftPrefix(await getSettingValue(PARALLEL_DRAFT_PREFIX_KEY))
}

/**
 * THE SWITCH AS THE ENQUEUE ASKS IT: remembered for a few seconds, so that with the switch OFF (the state nearly every installation is in) a sales-invoice enqueue does not spend a
 * settings read on a feature that is not in use. Only the ENQUEUE uses this; every boundary that can SEND a draft (the claim, the delivery hold, the retirement sweep) reads
 * {@link isParallelDraftInvoiceEnabled} fresh. A stale answer here costs at most one extra shadow, or one extra draft that the claim boundary then refuses or retires, for the
 * length of the window; it can never send anything.
 */
export const PARALLEL_DRAFT_SWITCH_ENQUEUE_TTL_MS = 10_000
let enqueueSwitch: { value: boolean; at: number } | null = null

export async function isParallelDraftInvoiceEnabledForEnqueue(now: () => number = Date.now): Promise<boolean> {
  const at = now()
  if (enqueueSwitch && at - enqueueSwitch.at >= 0 && at - enqueueSwitch.at < PARALLEL_DRAFT_SWITCH_ENQUEUE_TTL_MS) return enqueueSwitch.value
  const value = await isParallelDraftInvoiceEnabled()
  enqueueSwitch = { value, at }
  return value
}

/**
 * Forget the remembered answer (tests). Nothing in the application calls this: the switch is an admin-only system switch written by the settings CLI (scripts/settings-cli.ts) in
 * ANOTHER process, so a reset from the write path could not reach this process's memo. The memo expires by itself after {@link PARALLEL_DRAFT_SWITCH_ENQUEUE_TTL_MS}; see the safety
 * argument above for why a stale answer inside that window is harmless.
 */
export function resetParallelDraftSwitchEnqueueCache(): void {
  enqueueSwitch = null
}
