'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireAdmin, requirePermission } from '@/lib/auth/server'
import { logActivityInTransaction } from '@/lib/activity-log'
import { getWcCredentials } from '@/lib/connectors/woocommerce/api'
import { ADOPTION_CONCERNS, ADOPTION_NOTES, type AdoptionReviewRow } from '@/lib/connectors/woocommerce/tax-rate-plan'
import { createWooTaxWriterDeps } from '@/lib/connectors/woocommerce/tax-rate-session'
import {
  confirmWooAdoptionRows,
  readWooAdoptionReview,
  type WooAdoptionReadDeps,
  type WooAdoptionRowStatus,
  type WooTaxRefusalCode,
} from '@/lib/connectors/woocommerce/tax-rate-writer'

// ---------------------------------------------------------------------------
// Confirming which shop tax rate is which IMS tax rate, on screen. It records the confirmation in IMS only: the store is READ, never written (the
// dependencies handed on carry no write port). The `sync` permission shows the list; only an
// administrator confirms, because a confirmed rate is one IMS may later correct or delete in the shop.
// ---------------------------------------------------------------------------

export type ShopTaxMatchSide = { name: string; country: string; state: string; taxClass: string; percent: number | null }
export type ShopTaxMatch = {
  wooId: string
  imsRateId: string
  fingerprint: string
  shop: ShopTaxMatchSide & { postcode: string; city: string }
  ims: ShopTaxMatchSide
  /** Why it is unclear: non-empty means it can only be confirmed on its own. */
  concerns: string[]
  notes: string[]
}
export type ShopTaxMatchList = { matches: ShopTaxMatch[]; error: string | null }
export type ShopTaxMatchConfirmation = {
  success: boolean
  error?: string
  confirmed: number
  alreadyConfirmed: number
  /** Refused because the shop or IMS side is not what was shown. */
  changed: string[]
  /** Refused because an unclear match cannot be confirmed together with others. */
  needsOwnConfirm: string[]
}

const PROBLEMS: Partial<Record<WooTaxRefusalCode, string>> = {
  WOO_UNREADABLE: 'The shop’s tax rates could not be read, so nothing was changed. Check the shop connection and try again.',
  STORE_UNIDENTIFIED: 'No shop connection is set up, so there is nothing to match against.',
  IMS_UNREADABLE: 'The IMS tax rates could not be read, so nothing was changed. Try again.',
  STORE_CHANGED: 'The shop address changed while this ran, so nothing was changed. Show the matches again.',
  BUSY: 'The shop tax rates are being worked on by another job. Nothing was changed. Try again in a few minutes.',
}
const problem = (code: WooTaxRefusalCode): string => PROBLEMS[code] ?? 'The matches could not be saved, so nothing was changed. Show the matches again.'

async function readDeps(): Promise<WooAdoptionReadDeps> {
  const pinned = await getWcCredentials().catch(() => null)
  const { readWoo, storeIdentity, configuredStoreIdentity } = createWooTaxWriterDeps({ pinned, configured: () => getWcCredentials() })
  return { readWoo, storeIdentity, configuredStoreIdentity }
}

const percentOf = (text: string | null): number | null => (text === null || text === '' || !Number.isFinite(Number(text)) ? null : Number(text))

function toMatch(row: AdoptionReviewRow): ShopTaxMatch {
  return {
    wooId: row.wooId,
    imsRateId: row.imsRateId,
    fingerprint: row.fingerprint,
    shop: { name: row.shop.name, country: row.shop.country, state: row.shop.state, taxClass: row.shop.class || 'standard', percent: percentOf(row.shop.rate), postcode: row.shop.postcode, city: row.shop.city },
    ims: { name: row.ims.name, country: row.ims.country, state: row.ims.state, taxClass: row.ims.class, percent: percentOf(row.ims.percent) },
    concerns: row.concerns.map((c) => ADOPTION_CONCERNS[c]),
    notes: row.notes.map((n) => ADOPTION_NOTES[n]),
  }
}

/** The matches waiting to be confirmed. Reads the shop (never on page load: the card calls it from a button). */
export async function getShopTaxMatchesToConfirm(): Promise<ShopTaxMatchList> {
  await requirePermission('sync')
  try {
    const result = await readWooAdoptionReview(await readDeps())
    if (result.review === null) return { matches: [], error: problem(result.refused) }
    return { matches: result.review.rows.map(toMatch), error: null }
  } catch {
    return { matches: [], error: 'The matches could not be loaded. Try again.' }
  }
}

const confirmSchema = z.array(z.object({ wooId: z.string().min(1).max(32), imsRateId: z.string().min(1).max(64), fingerprint: z.string().regex(/^[0-9a-f]{64}$/) })).min(1).max(1000)

/** Administrators only. Records the given matches as confirmed, in IMS only. More than one at once never includes an unclear one; a row that changed since it was shown is refused. */
export async function confirmShopTaxMatches(input: Array<{ wooId: string; imsRateId: string; fingerprint: string }>): Promise<ShopTaxMatchConfirmation> {
  const session = await requireAdmin()
  const userId = (session as { user?: { id?: string | null } } | null | undefined)?.user?.id ?? null
  const none = { confirmed: 0, alreadyConfirmed: 0, changed: [], needsOwnConfirm: [] }
  const parsed = confirmSchema.safeParse(input)
  if (!parsed.success) return { success: false, error: 'Nothing was selected to confirm.', ...none }
  try {
    const result = await confirmWooAdoptionRows(await readDeps(), {
      selection: parsed.data,
      record: async (tx, rows) => {
        const pairs = rows.map((r) => `shop rate ${r.wooId} "${r.shop.name}" = IMS rate "${r.imsRateName}"`)
        await logActivityInTransaction(tx, {
          userId,
          entityType: 'SETTING',
          tag: 'sync',
          action: 'storefront_tax_mapping_confirmed',
          description: `Confirmed ${rows.length} shop tax rate match${rows.length === 1 ? '' : 'es'}: ${pairs.join('; ')}`,
          metadata: { matches: rows.map((r) => ({ externalTaxRateId: r.wooId, externalName: r.shop.name, taxRateId: r.imsRateId, taxRateName: r.imsRateName, unclear: r.concerns })), via: 'confirm-matches-card' },
        })
      },
    })
    if (result.outcome === 'REFUSED') return { success: false, error: problem(result.code), ...none }
    const ids = (status: WooAdoptionRowStatus): string[] => result.rows.filter((r) => r.status === status).map((r) => r.wooId)
    revalidatePath('/sync')
    return { success: true, confirmed: ids('CONFIRMED').length, alreadyConfirmed: ids('ALREADY_CONFIRMED').length, changed: ids('CHANGED'), needsOwnConfirm: ids('NEEDS_OWN_CONFIRM') }
  } catch {
    return { success: false, error: 'The matches could not be saved, so nothing was changed. Show the matches again.', ...none }
  }
}
