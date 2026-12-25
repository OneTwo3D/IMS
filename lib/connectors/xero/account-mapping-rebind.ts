/**
 * o3d-6thk1 — A XERO TENANT REBIND MUST NOT LEAVE ORGANISATION-KEYED MAPPING ON THE PREVIOUS ORGANISATION,
 * AND MUST NOT DESTROY A MAPPING IT CANNOT PROVE IS WRONG.
 *
 * IMS's account codes, payment-account map and tax-type mappings are per-CONNECTOR, not per-tenant: they
 * hold ONE organisation's chart. `bindXeroTenant` pinned the new organisation and touched none of them, so
 * after a rebind every document raised afterwards was stamped with the NEW tenant, passed the egress tenant
 * verdict, and posted the PREVIOUS organisation's codes and tax types. Two organisations on Xero's standard
 * chart make that SILENT.
 *
 * THREE ANSWERS, because there are three different things the instance can know about whose mapping it is:
 *
 *   • KNOWN SAME (the stamp, or failing it the token row's tenant, names the bound organisation): nothing
 *     is touched, the cached chart included.
 *
 *   CACHES (the cached chart, the drift snapshot) are cleared on EVERY path other than known-same, whether or
 *   not a mapping exists: they can be populated before any role is saved, and keeping them would offer the
 *   previous organisation's accounts for the new one's re-map. MAPPINGS (operator work) are cleared only on a
 *   KNOWN change and held when merely unproven.
 *   • KNOWN DIFFERENT (the stamp or the token row names ANOTHER organisation): the mapping is wrong, so it
 *     is CLEARED in the binding transaction and sync is switched OFF. Readiness then names every missing
 *     piece when the operator re-maps and tries to re-enable.
 *   • UNKNOWN (no stamp, no token row — an instance bound before the stamp existed, then disconnected;
 *     Disconnect deletes the token and the pin and PRESERVES the mapping) WITH a mapping present: the
 *     mapping is KEPT, sync is switched OFF, and NOTHING is stamped. "Could not show it is the same
 *     organisation" is not "it is another organisation", and deleting a working configuration on that
 *     ground turns the ordinary Disconnect-and-reconnect recovery into a configuration loss and an outage
 *     (Codex round 1, HIGH). The operator clears it with an explicit, audited confirmation
 *     (`confirmMappingOwnership`), or re-maps; readiness refuses to enable sync until one of those.
 *
 * THE HOLD IS PERSISTED (`xero_account_mapping_unconfirmed`, Codex round 2, HIGH). The first reconnect of a
 * pre-stamp instance creates a TOKEN for whichever organisation the operator selected. If a later consent
 * were allowed to read that token row as "the mapping's owner", a SECOND consent to the same organisation
 * would stamp the retained mapping as owned with nobody having confirmed it, and a wrong first choice would
 * become the owner by repetition. The token row proves which organisation the TOKEN is for, never which one
 * the MAPPING was made for, so it is evidence of the mapping's owner ONLY when it pre-dates any hold (an
 * instance bound before the stamp existed and never disconnected: the best evidence there is, and the
 * pre-existing behaviour). While the hold is set, a bind to ANY organisation keeps the mapping, keeps sync
 * OFF and stamps nothing; only the explicit confirmation (or the mapping being gone) ends it. A re-map and
 * save does NOT end it: the operator may keep codes the new chart shares, and "I saved the form" is not
 * "I checked each account", so the confirm button is the one path.
 *
 * The stamp (`xero_account_mapping_tenant_id`) is the durable evidence: written by every bind that leaves
 * ownership known, and by every mapping SAVE made while the mapping's ownership is not in doubt, so it
 * survives a Disconnect.
 *
 * EVERY ORGANISATION-KEYED SETTING AND TABLE COLUMN, and what happens to each (one list, kept here so the
 * next one is added to it rather than discovered):
 *
 *   settings
 *     xero_*_account (23 roles)                         CLEAR on known change   (XERO_ACCOUNT_ROLE_KEYS)
 *     accounting_payment_account_map                    CLEAR                   (Xero bank-account ids)
 *     accounting_reverse_charge_sales_tax_type          CLEAR                   (Xero tax-type code)
 *     accounting_reverse_charge_purchase_tax_type       CLEAR                   (Xero tax-type code)
 *     xero_tax_rate_drift_current / _last_checked_at    CLEAR as a cache (same rule as the chart)
 *     xero_account_mapping_tenant_id                    the stamp itself
 *     xero_account_mapping_unconfirmed                  the persisted unknown-provenance hold
 *     xero_sync_enabled                                 OFF on known change AND on unknown-with-mapping
 *     xero_expected_tenant_id / xero_pin_release_witness the binding, owned by bindXeroTenant
 *     xero_client_id / xero_client_secret               LEAVE: the app's own credentials, valid for any org
 *     xero_sync_* modes, xero_daily_batch_enabled,
 *       xero_payment_polling_enabled, xero_sync_attach_pdf  LEAVE: behaviour switches, not keyed to an org
 *     xero_last_payment_poll                            LEAVE: a time cursor; the new org's payments are
 *                                                       dated after it, and the poller is gated on sync
 *     accounting_invoice_url_template / bill_url_template LEAVE: operator-typed deep links, cosmetic; they
 *                                                       post nothing
 *   tables
 *     tax_rates.accounting_tax_type                     CLEAR (the second HIGH): readiness only checked
 *     tax_rate_components.accounting_tax_type           CLEAR  non-empty, so old types passed it
 *     accounting_accounts (cached chart, connector xero) CLEAR on EVERY change or unprovable organisation, with
 *                                                       or without a mapping (o3d-fgrcx; round 3): a cache,
 *                                                       and Sync accounts refills it from the new org
 *     customers/suppliers.accountingContactId,
 *       products.accountingItemId (+ provenance)        LEAVE: "<connector>:<tenantId>" provenance makes
 *                                                       readers ignore another organisation's ids;
 *                                                       Disconnect already clears them
 *     purchase_invoices/sales_orders/refunds/... external document ids, accounting_sync_logs,
 *       accounting_events, account balance snapshots    LEAVE: history of what was posted where; the
 *                                                       tenant stamp on each row is what refuses it at
 *                                                       egress
 *     accounting_tokens                                 owned by bindXeroTenant
 *
 * NOT an auto-remap (matching old codes to a new chart is a guess that posts silently) and NOT a data
 * migration (nothing stored is rewritten, only cleared or kept).
 */

import { XERO_CHART_OF_ACCOUNTS_LAST_SUCCESS_SETTING } from '@/lib/ops/read-sync-liveness-constants'
import { XERO_SETTING_KEYS } from './settings'

/** Which organisation the account mapping is OWNED by. Written by the binding and by an owned save. */
export const XERO_ACCOUNT_MAPPING_TENANT_KEY = 'xero_account_mapping_tenant_id'

/** The shared payment-account map: one row, but its VALUES are Xero's own bank-account ids. */
export const PAYMENT_ACCOUNT_MAP_KEY = 'accounting_payment_account_map'

/** Present ('true') while a mapping of unknown provenance is held for confirmation. See the header. */
export const XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY = 'xero_account_mapping_unconfirmed'

export const SYNC_ENABLED_KEY = 'xero_sync_enabled'

/** The account roles (twenty-two), derived from the settings module's own key list so a sixteenth is covered. */
export const XERO_ACCOUNT_ROLE_KEYS: readonly string[] = XERO_SETTING_KEYS.filter(
  (key) => key.startsWith('xero_') && key.endsWith('_account'),
)

/** The reverse-charge tax-type settings: Xero tax-type CODES, the second kind of org-keyed code. */
export const REVERSE_CHARGE_TAX_TYPE_KEYS = [
  'accounting_reverse_charge_sales_tax_type',
  'accounting_reverse_charge_purchase_tax_type',
] as const

/** Settings whose presence means "a mapping exists that belongs to some organisation". */
export const XERO_ACCOUNT_MAPPING_KEYS: readonly string[] = [
  ...XERO_ACCOUNT_ROLE_KEYS,
  PAYMENT_ACCOUNT_MAP_KEY,
  ...REVERSE_CHARGE_TAX_TYPE_KEYS,
]

/** Derived from the old organisation's data; cleared with it, never evidence of a mapping. */
export const DERIVED_ORG_KEYED_KEYS = [
  'xero_tax_rate_drift_current',
  'xero_tax_rate_drift_last_checked_at',
  // The chart-of-accounts refresh's last-success stamp describes the cached chart, which is deleted below with the rest.
  XERO_CHART_OF_ACCOUNTS_LAST_SUCCESS_SETTING,
] as const

/** The part of a Prisma transaction client this module uses. */
/**
 * A tax rate holds an organisation's Xero tax type in TWO columns: the charged type (accountingTaxType) and, on a rate sold under IOSS or VOEC, the zero-rated type its lines post on
 * (schemePostingTaxType, e.g. TAX131). Both are that organisation's codes, so both are counted as a mapping and both are cleared when the organisation changes.
 */
export type TaxRateTypeHeld = { OR: [{ accountingTaxType: { not: null } }, { schemePostingTaxType: { not: null } }] }
export const TAX_RATE_TYPE_HELD: TaxRateTypeHeld = { OR: [{ accountingTaxType: { not: null } }, { schemePostingTaxType: { not: null } }] }

export type AccountMappingRebindTx = {
  setting: {
    findUnique(args: { where: { key: string } }): Promise<{ value: string } | null>
    findMany(args: { where: { key: { in: string[] } } }): Promise<Array<{ key: string; value: string }>>
    create(args: { data: { key: string; value: string } }): Promise<unknown>
    update(args: { where: { key: string }; data: { value: string } }): Promise<unknown>
    deleteMany(args: { where: { key: { in: string[] } } }): Promise<{ count: number }>
  }
  accountingToken: {
    findUnique(args: { where: { connector: string }; select: { tenantId: true; tenantName?: true } }): Promise<{ tenantId: string | null; tenantName?: string | null } | null>
  }
  taxRate: {
    count(args: { where: TaxRateTypeHeld }): Promise<number>
    updateMany(args: { where: TaxRateTypeHeld; data: { accountingTaxType: null; schemePostingTaxType: null } }): Promise<{ count: number }>
  }
  taxRateComponent: {
    count(args: { where: { accountingTaxType: { not: null } } }): Promise<number>
    updateMany(args: { where: { accountingTaxType: { not: null } }; data: { accountingTaxType: null } }): Promise<{ count: number }>
  }
  accountingAccount: {
    deleteMany(args: { where: { connector: string } }): Promise<{ count: number }>
  }
}

export type PreviousMappingOrganisation = { tenantId: string | null; basis: 'stamp' | 'token' | 'unknown' | 'hold' }

/**
 * Who the mapping currently belongs to, as far as the instance can tell. MUST be read BEFORE the binding
 * writes the new token row, which overwrites the only other record of it.
 */
export async function readPreviousMappingOrganisation(
  tx: AccountMappingRebindTx,
  connector: string,
): Promise<PreviousMappingOrganisation> {
  // The hold FIRST: while it is set, no tenant (stamp, token row) is evidence of anything about the mapping.
  const held = (await tx.setting.findUnique({ where: { key: XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY } }))?.value?.trim() === 'true'
  if (held) return { tenantId: null, basis: 'hold' }
  const stamp = (await tx.setting.findUnique({ where: { key: XERO_ACCOUNT_MAPPING_TENANT_KEY } }))?.value?.trim()
  if (stamp) return { tenantId: stamp, basis: 'stamp' }
  const token = await tx.accountingToken.findUnique({ where: { connector }, select: { tenantId: true } })
  if (token?.tenantId) return { tenantId: token.tenantId, basis: 'token' }
  return { tenantId: null, basis: 'unknown' }
}

/** A mapping row counts as present when it holds something other than the empty defaults. */
export function holdsMapping(key: string, value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '') return false
  return !(key === PAYMENT_ACCOUNT_MAP_KEY && trimmed === '{}')
}

export type MappingPresence = { settingKeys: string[]; taxRates: number; taxRateComponents: number; any: boolean }

/** What organisation-keyed mapping is currently stored. Read under the mapping lock where the caller holds it. */
export async function readMappingPresence(tx: AccountMappingRebindTx): Promise<MappingPresence> {
  const rows = await tx.setting.findMany({ where: { key: { in: [...XERO_ACCOUNT_MAPPING_KEYS] } } })
  const settingKeys = rows.filter((row) => holdsMapping(row.key, row.value)).map((row) => row.key)
  const [taxRates, taxRateComponents] = await Promise.all([
    tx.taxRate.count({ where: TAX_RATE_TYPE_HELD }),
    tx.taxRateComponent.count({ where: { accountingTaxType: { not: null } } }),
  ])
  return { settingKeys, taxRates, taxRateComponents, any: settingKeys.length > 0 || taxRates > 0 || taxRateComponents > 0 }
}

export type AccountMappingResetOutcome =
  | { kind: 'none' }
  | {
    kind: 'cleared'
    previous: PreviousMappingOrganisation
    clearedKeys: string[]
    taxRatesCleared: number
    taxRateComponentsCleared: number
    chartRowsCleared: number
    syncWasEnabled: boolean
  }
  | { kind: 'unconfirmed'; previous: PreviousMappingOrganisation; keptKeys: string[]; chartRowsCleared: number; syncWasEnabled: boolean }

async function writeStamp(tx: AccountMappingRebindTx, tenantId: string): Promise<void> {
  const stamped = await tx.setting.findUnique({ where: { key: XERO_ACCOUNT_MAPPING_TENANT_KEY } })
  if (stamped) {
    if (stamped.value !== tenantId) await tx.setting.update({ where: { key: XERO_ACCOUNT_MAPPING_TENANT_KEY }, data: { value: tenantId } })
  } else {
    await tx.setting.create({ data: { key: XERO_ACCOUNT_MAPPING_TENANT_KEY, value: tenantId } })
  }
  // Owning the mapping ends any hold: the only ways here are the explicit confirmation, a bind with nothing
  // mapped, and a save that took ownership of an unmapped slate.
  await tx.setting.deleteMany({ where: { key: { in: [XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY] } } })
}

async function setHold(tx: AccountMappingRebindTx): Promise<void> {
  const held = await tx.setting.findUnique({ where: { key: XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY } })
  if (held) {
    if (held.value !== 'true') await tx.setting.update({ where: { key: XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY }, data: { value: 'true' } })
  } else {
    await tx.setting.create({ data: { key: XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY, value: 'true' } })
  }
}

async function readSyncEnabled(tx: AccountMappingRebindTx): Promise<boolean> {
  return (await tx.setting.findUnique({ where: { key: SYNC_ENABLED_KEY } }))?.value?.trim() === 'true'
}

export type MappingResetDecision = 'same' | 'stamp-only' | 'hold' | 'clear'

/**
 * THE ONE SPELLING of the rebind rule, as a pure verdict: what a bind to `newTenantId` must do to the account mapping.
 * `bindXeroTenant` (through `resetAccountMappingForOrganisationChange`) and the raw-SQL pin writers
 * (`establishXeroPinRaw`) both ask it, so they cannot disagree.
 *
 *   same        the previous organisation is KNOWN to be the new one: touch nothing.
 *   stamp-only  the organisation changed or is unproven but nothing is mapped: clear caches, own the empty slate.
 *   hold        unproven provenance WITH a mapping: keep it, hold sync, stamp nothing.
 *   clear       KNOWN different with a mapping: clear every mapped piece, then own the empty slate.
 */
export function mappingResetDecision(params: { previousTenantId: string | null; newTenantId: string; mappingPresent: boolean }): MappingResetDecision {
  if (params.previousTenantId !== null && params.previousTenantId === params.newTenantId) return 'same'
  if (!params.mappingPresent) return 'stamp-only'
  if (params.previousTenantId === null) return 'hold'
  return 'clear'
}

/**
 * Apply the rebind rule inside the binding transaction. Call it AFTER the binding rows are written and
 * pass the organisation read BEFORE them.
 */
export async function resetAccountMappingForOrganisationChange(
  tx: AccountMappingRebindTx,
  params: { previous: PreviousMappingOrganisation; newTenantId: string; connector: string },
): Promise<AccountMappingResetOutcome> {
  const { previous, newTenantId, connector } = params
  const presence = await readMappingPresence(tx)

  // KNOWN SAME (the stamp, or a token row that pre-dates any hold, names the organisation being bound):
  // nothing about the organisation changed, so nothing is cleared, the chart cache included.
  const decision = mappingResetDecision({ previousTenantId: previous.tenantId, newTenantId, mappingPresent: presence.any })
  if (decision === 'same') {
    await writeStamp(tx, newTenantId)
    return { kind: 'none' }
  }

  // FROM HERE THE ORGANISATION CHANGED OR CANNOT BE SHOWN TO BE THE SAME, and that is decided BEFORE anything
  // asks whether a mapping exists (Codex round 3, HIGH). CACHES are cleared on every such path, mapping or no
  // mapping: the cached chart (and the drift snapshot) can be populated with nothing saved yet (an operator
  // syncs the chart before choosing a role), and then Disconnect and a bind to B would leave B's Sync page
  // offering A's accounts. A cache is harmless to lose (Sync accounts refills it), and "no way to attribute
  // it" is exactly the case where keeping it is the unsafe answer. MAPPINGS are different: they are
  // operator work, so they are cleared only when the change is KNOWN, and held when it is merely unproven.
  const chartRowsCleared = await clearOrganisationCaches(tx, connector)

  // Nothing mapped: nothing else to clear or hold. Stamp the organisation (which also retires a hold: with
  // no mapping left there is nothing to be unsure about).
  if (decision === 'stamp-only') {
    await writeStamp(tx, newTenantId)
    return { kind: 'none' }
  }

  const syncWasEnabled = await readSyncEnabled(tx)

  // UNKNOWN or HELD, with a mapping: keep it, hold sync, stamp nothing, PERSIST the hold. While a hold is
  // active the previous organisation is `hold`, so a second consent (to the same organisation or a
  // different one) lands here again and cannot promote a token row into ownership.
  if (decision === 'hold') {
    await setHold(tx)
    if (syncWasEnabled) await tx.setting.deleteMany({ where: { key: { in: [SYNC_ENABLED_KEY] } } })
    return { kind: 'unconfirmed', previous, keptKeys: presence.settingKeys, chartRowsCleared, syncWasEnabled }
  }

  // KNOWN DIFFERENT with a mapping: clear every mapped piece, switch sync off, then own the (now empty)
  // slate. An ABSENT settings row is the default for every key here (empty account, sync 'false'), so
  // deleting is the clear.
  await tx.setting.deleteMany({ where: { key: { in: [...presence.settingKeys, SYNC_ENABLED_KEY] } } })
  const [taxRates, taxRateComponents] = await Promise.all([
    tx.taxRate.updateMany({ where: TAX_RATE_TYPE_HELD, data: { accountingTaxType: null, schemePostingTaxType: null } }),
    tx.taxRateComponent.updateMany({ where: { accountingTaxType: { not: null } }, data: { accountingTaxType: null } }),
  ])
  await writeStamp(tx, newTenantId)
  return {
    kind: 'cleared',
    previous,
    clearedKeys: presence.settingKeys,
    taxRatesCleared: taxRates.count,
    taxRateComponentsCleared: taxRateComponents.count,
    chartRowsCleared,
    syncWasEnabled,
  }
}

/** The organisation-keyed CACHES (not mappings): the cached chart of accounts and the derived drift snapshot. */
async function clearOrganisationCaches(tx: AccountMappingRebindTx, connector: string): Promise<number> {
  await tx.setting.deleteMany({ where: { key: { in: [...DERIVED_ORG_KEYED_KEYS] } } })
  return (await tx.accountingAccount.deleteMany({ where: { connector } })).count
}

// ---------------------------------------------------------------------------
// Ownership as a readiness fact, and the writes that must respect it
// ---------------------------------------------------------------------------

export type MappingOwnership = {
  /** 'owned': nothing to own, or the stamp names the bound organisation. */
  state: 'owned' | 'unconfirmed' | 'other-organisation'
  boundTenantId: string | null
  boundTenantName: string | null
  /** The organisation the stamp names, when it names one. */
  stampedTenantId: string | null
}

/** Pure: the verdict from its three inputs, so the rule has one spelling. */
export function mappingOwnershipVerdict(params: {
  boundTenantId: string | null
  stampedTenantId: string | null
  mappingPresent: boolean
}): MappingOwnership['state'] {
  const { boundTenantId, stampedTenantId, mappingPresent } = params
  if (!boundTenantId || !mappingPresent) return 'owned'
  if (stampedTenantId === null) return 'unconfirmed'
  return stampedTenantId === boundTenantId ? 'owned' : 'other-organisation'
}

/**
 * THE ONE SPELLING of "may sync be enabled": connected, every account mapped, every tax rate mapped, AND the
 * stored mapping is known to belong to the connected organisation. Pure so the truth table is testable.
 */
export function syncReadinessVerdict(params: {
  connected: boolean
  missingAccounts: number
  missingTaxTypes: number
  ownership: MappingOwnership['state']
}): boolean {
  return params.connected && params.missingAccounts === 0 && params.missingTaxTypes === 0 && params.ownership === 'owned'
}

export async function readMappingOwnership(tx: AccountMappingRebindTx, connector: string): Promise<MappingOwnership> {
  const token = await tx.accountingToken.findUnique({ where: { connector }, select: { tenantId: true, tenantName: true } })
  const stamp = (await tx.setting.findUnique({ where: { key: XERO_ACCOUNT_MAPPING_TENANT_KEY } }))?.value?.trim() || null
  const presence = await readMappingPresence(tx)
  const boundTenantId = token?.tenantId ?? null
  return {
    state: mappingOwnershipVerdict({ boundTenantId, stampedTenantId: stamp, mappingPresent: presence.any }),
    boundTenantId,
    boundTenantName: token?.tenantName ?? null,
    stampedTenantId: stamp,
  }
}

export type MappingWriteGate =
  | { ok: true; boundTenantId: string | null; stampAfterWrite: boolean }
  | { ok: false; error: string }

/**
 * Decide, UNDER THE MAPPING LOCK, whether a mapping save may proceed and whether it may stamp ownership.
 *
 * `expectedTenantId` is the organisation the operator's page was rendered against. A save composed for a
 * DIFFERENT organisation (a tab left open across a rebind) would restore the previous organisation's
 * values over the cleared mapping, stamped as the new one's, so it is refused. `undefined` skips the
 * check (a caller with no page); `null` means the page saw no connection.
 *
 * It stamps only when ownership is not in doubt: the stamp already names the bound organisation, or
 * there is no mapping yet and no stamp. A save cannot confirm the provenance of values it did not
 * write, so on an UNCONFIRMED mapping the explicit confirmation is the one way to take ownership.
 */
export async function gateMappingSave(
  tx: AccountMappingRebindTx,
  params: { connector: string; expectedTenantId?: string | null },
): Promise<MappingWriteGate> {
  const ownership = await readMappingOwnership(tx, params.connector)
  const bound = ownership.boundTenantId
  if (params.expectedTenantId !== undefined && (params.expectedTenantId ?? null) !== bound) {
    return {
      ok: false,
      error: 'The connected Xero organisation changed after this page was loaded, so this save was NOT applied '
        + '(it could restore the previous organisation\'s account mapping). Reload the page, review the mapping and save again.',
    }
  }
  const noMappingYet = ownership.state === 'owned' && ownership.stampedTenantId === null
  const stampAfterWrite = bound !== null && (ownership.stampedTenantId === bound || noMappingYet)
  return { ok: true, boundTenantId: bound, stampAfterWrite }
}

export async function stampMappingOwner(tx: AccountMappingRebindTx, tenantId: string): Promise<void> {
  await writeStamp(tx, tenantId)
}

export type MappingConfirmation =
  | { ok: true; tenantId: string; tenantName: string | null; previousStamp: string | null; changed: boolean }
  | { ok: false; error: string }

/**
 * The explicit, audited confirmation that the stored mapping belongs to the bound organisation. The caller
 * records who and when (activity log). Idempotent: already owned changes nothing.
 */
export async function confirmMappingOwnership(
  tx: AccountMappingRebindTx,
  params: { connector: string; expectedTenantId: string },
): Promise<MappingConfirmation> {
  const ownership = await readMappingOwnership(tx, params.connector)
  if (!ownership.boundTenantId) return { ok: false, error: 'Xero is not connected, so there is no organisation to confirm the mapping against.' }
  if (ownership.boundTenantId !== params.expectedTenantId) {
    return { ok: false, error: 'The connected Xero organisation changed since this page was loaded. Reload and confirm again.' }
  }
  const changed = ownership.stampedTenantId !== ownership.boundTenantId
  if (changed) await writeStamp(tx, ownership.boundTenantId)
  return { ok: true, tenantId: ownership.boundTenantId, tenantName: ownership.boundTenantName, previousStamp: ownership.stampedTenantId, changed }
}

// ---------------------------------------------------------------------------
// Operator text. It says what IMS did and what it did NOT establish: nothing here is a claim about documents
// already queued or posted (that is the tenant check's and the ledger's), so it makes none.
// ---------------------------------------------------------------------------

export function xeroAccountMappingResetMessage(params: {
  tenantName: string | null
  outcome: Exclude<AccountMappingResetOutcome, { kind: 'none' }>
}): string {
  const { tenantName, outcome } = params
  const org = tenantName ?? 'this Xero organisation'
  if (outcome.kind === 'unconfirmed') {
    return (
      `Connected to ${org}. IMS could not confirm which organisation this mapping was set up for: sync is OFF until you confirm `
      + `the mapping belongs to ${org}. The mapping (accounts, payment map and tax types) was kept exactly as it was; `
      + 'The cached chart of accounts was cleared (it could not be attributed to this organisation), so the account choices '
      + 'are empty until you run Sync accounts. Open Sync settings, run Sync accounts, correct anything that belongs to another '
      + 'organisation, and press the confirm button (saving the form alone does not end the hold), then switch sync back on.'
    )
  }
  const was = outcome.previous.tenantId ?? 'an organisation IMS has no record of'
  const parts = [
    `${outcome.clearedKeys.length} mapping setting${outcome.clearedKeys.length === 1 ? '' : 's'}`,
    `${outcome.taxRatesCleared + outcome.taxRateComponentsCleared} tax-type mapping${outcome.taxRatesCleared + outcome.taxRateComponentsCleared === 1 ? '' : 's'}`,
  ]
  return (
    `Connected to ${org}, which is not the organisation the account mapping was set up for (${was}). `
    + `${parts.join(' and ')} described that other organisation's chart, so they were cleared`
    + `${outcome.syncWasEnabled ? ' and Xero sync was switched off' : ''}: IMS will not post to Xero until the accounts and tax types are re-mapped. `
    + 'Open Sync settings, sync the chart of accounts, choose the account for each role and the Xero tax type for each IMS tax rate, then switch sync back on.'
  )
}
