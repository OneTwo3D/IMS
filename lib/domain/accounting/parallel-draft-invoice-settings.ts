import { getSettingValue } from '@/lib/settings-store'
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

/** The configured number prefix (default `IMS-`); a stored value that is not an allowed prefix reads as the default. */
export async function readParallelDraftPrefix(): Promise<string> {
  return resolveParallelDraftPrefix(await getSettingValue(PARALLEL_DRAFT_PREFIX_KEY))
}
