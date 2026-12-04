import { ACCOUNTING_CONNECTORS } from '@/lib/connectors/accounting-registry'
import { accountingSyncEnabledSettingKey } from '@/lib/domain/accounting/sync-row-claimability'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { db } from '@/lib/db'

/**
 * MAY AN OPERATOR-TRIGGERED READ GO OUT TO THIS ACCOUNTING CONNECTOR NOW? (the gate "verify absent" refuses behind)
 *
 * Reads are not held by the outbound-write hold (that holds WRITES); what decides whether IMS may read from an accounting system at all is the
 * installation's own switch-on state: P0 (preparing) has the connector's sync toggle off, and P1 and later read with it on (the readiness
 * gate's phase table, docs/installation.md). So a read is permitted only when
 *   1. the row's connector is the ACTIVE accounting connector (a retired connector's ledger is not the one being run), and
 *   2. that connector's sync toggle is ON.
 * There is deliberately no separate switch: an operator-triggered read follows the same state the scheduled reads (payment poll, balance snapshot) do,
 * and "flip nothing live" is satisfied because nothing here turns anything on - with the toggle off the action refuses, naming why.
 * A connection that is not live is not this gate's to judge: the lookup then fails and the verification records nothing.
 *
 * Returns the reason a read is not permitted, or null.
 */
export async function accountingReadRefusal(connector: string): Promise<string | null> {
  let active: string | null = null
  for (const candidate of ACCOUNTING_CONNECTORS) {
    if (await isIntegrationPluginEnabled(candidate.id)) { active = candidate.id; break }
  }
  if (active !== connector) {
    return `Reading from the accounting system is not permitted for this row: ${connector} is not the active accounting connector${active ? ` (${active} is)` : ' (none is switched on)'}. Nothing was asked.`
  }
  const key = accountingSyncEnabledSettingKey(connector)
  const setting = key === null ? null : await db.setting.findUnique({ where: { key }, select: { value: true } })
  if (setting?.value !== 'true') {
    return `Reading from the accounting system is not permitted yet: ${connector} sync is switched off on this installation (it is switched on when the installation goes live on the accounting system). Nothing was asked.`
  }
  return null
}
