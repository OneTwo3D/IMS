import type { Prisma } from '@/app/generated/prisma/client'
import {
  accountCodeIsMapped,
  adjustmentVerdictRequiresAccounts,
  matchAdjustmentReason,
  STOCK_COUNT_REASON_NAME,
} from '@/lib/domain/inventory/stock-adjustment-policy'

/**
 * THE TURN-ON INTERLOCK OF `stock_adjustment_reason_cost_required` (the settings command runs it in the dry run and again inside the write transaction).
 *
 * With the switch ON every stock adjustment must name an ACTIVE adjustment reason, and (when the accounting connector would post the adjustment's journal) that reason must
 * carry an account and an inventory account must be mapped (lib/domain/inventory/stock-adjustment-policy.ts: unmappedReasonMessage). Turning it on with no active reason,
 * or, while the journal would post, with no inventory account or no active reason that has an account, would refuse every adjustment from the first minute, so it is refused here.
 *
 * "While the journal would post" is the write path's own test (adjustmentVerdictRequiresAccounts: a connector is active and its INVENTORY_ADJUSTMENT posting verdict is
 * post or chart-retired), not just "Xero sync is on": with the inventory-adjustment sync type off nothing is ever refused, so nothing is required here either. An account
 * counts as mapped by the same test the write path uses (accountCodeIsMapped).
 */

export type PostingState = { connectorPresent: boolean; inventoryAccount: string | null; verdict: string | null }
export type StockAdjustmentSwitchOnDeps = {
  /** The accounting settings and the INVENTORY_ADJUSTMENT posting verdict, as the write path reads them. Absent = the live ones (a read, never a call to the ledger). */
  postingState(): Promise<PostingState>
}

async function livePostingState(): Promise<PostingState> {
  const { accountingPostingVerdictForChart, getAccountingSettings } = await import('@/lib/accounting')
  const settings = await getAccountingSettings()
  const verdict = settings.connector ? (await accountingPostingVerdictForChart(settings.connector, 'INVENTORY_ADJUSTMENT')).verdict : null
  return { connectorPresent: Boolean(settings.connector), inventoryAccount: settings.inventoryAccount, verdict }
}

type ReasonClient = Pick<Prisma.TransactionClient, 'adjustmentReason'>

export async function stockAdjustmentSwitchOnRefusal(
  client: ReasonClient,
  deps: StockAdjustmentSwitchOnDeps = { postingState: livePostingState },
): Promise<string | null> {
  const active = await client.adjustmentReason.findMany({ where: { active: true }, select: { name: true, accountCode: true } })
  if (active.length === 0) {
    return 'stock_adjustment_reason_cost_required cannot be turned on: no active adjustment reason exists, so every stock adjustment would be refused. Create at least one active reason (Settings > Inventory > Adjustment Reasons), with a GL account, first.'
  }
  const state = await deps.postingState()
  if (!adjustmentVerdictRequiresAccounts(state.connectorPresent, state.verdict)) return null
  if (!accountCodeIsMapped(state.inventoryAccount)) {
    return 'stock_adjustment_reason_cost_required cannot be turned on while the accounting connector would post stock adjustments and no inventory account is mapped: a valued adjustment would be refused instead of changing stock the ledger never sees. Map the inventory account first (Sync > Accounting settings).'
  }
  if (!active.some((r) => accountCodeIsMapped(r.accountCode))) {
    return 'stock_adjustment_reason_cost_required cannot be turned on while the accounting connector would post stock adjustments and no active adjustment reason has an account: every valued adjustment would be refused. Give at least one active reason a GL account (Settings > Inventory > Adjustment Reasons) first.'
  }
  return null
}

/**
 * What the dry run says about the setup, as plain lines (never a refusal: the stock-count reason is only needed once counts book variances, and an unmapped reason
 * only refuses the adjustments that use it). Lists the active reasons with no account, and whether the "Stock count" reason that a count without a chosen
 * reason posts under exists and is usable. Read-only.
 */
export async function stockAdjustmentSwitchOnAdvisories(client: ReasonClient): Promise<string[]> {
  const active = await client.adjustmentReason.findMany({ where: { active: true }, select: { id: true, name: true, accountCode: true } }) as Array<{ id?: string; name: string; accountCode: string | null }>
  const lines: string[] = []
  const unmapped = active.filter((r) => !accountCodeIsMapped(r.accountCode)).map((r) => r.name)
  if (unmapped.length > 0) {
    lines.push(`Advisory: ${unmapped.length} active adjustment reason${unmapped.length === 1 ? ' has' : 's have'} no account (${unmapped.map((n) => `"${n}"`).join(', ')}); a valued adjustment under ${unmapped.length === 1 ? 'it is' : 'any of them is'} refused while the journal would post. Map an account or deactivate ${unmapped.length === 1 ? 'it' : 'them'}.`)
  }
  const match = matchAdjustmentReason(STOCK_COUNT_REASON_NAME, active.map((r) => ({ id: r.id ?? r.name, name: r.name })))
  if (!match.ok) {
    lines.push(`Advisory: no single active adjustment reason is called "${STOCK_COUNT_REASON_NAME}" (${match.message}), so a stock count with no variance reason chosen is refused and nothing is booked. Create, activate and map it (Settings > Adjustment reasons).`)
  } else {
    const found = active.find((r) => (r.id ?? r.name) === match.reasonId)
    if (found && !accountCodeIsMapped(found.accountCode)) {
      lines.push(`Advisory: the "${STOCK_COUNT_REASON_NAME}" reason has no account, so a stock count variance posted under it is refused while the journal would post.`)
    }
  }
  return lines
}
