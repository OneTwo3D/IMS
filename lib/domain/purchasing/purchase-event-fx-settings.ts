import { PURCHASE_EVENT_FX_STEPS_COMPLETE, PURCHASE_EVENT_FX_SWITCH_KEY, SWITCH_AUDIT_ACTION, readSwitchVersionStamp } from '@/lib/domain/settings/system-switches'

/**
 * PER-EVENT FX RATES FOR PURCHASING (o3d-hqvrp.51): the one reader of the master switch, for the code that will apply the policy.
 *
 * `purchase_event_fx_rates_enabled` is ON only for the exact string `true` (every boolean system switch reads that way); absent, or anything else, is off,
 * and off means no purchase valuation or posting changes. Read on the caller's client, so a transaction reads its own snapshot.
 *
 * Read by the receipt valuation (lib/domain/purchasing/purchase-receipt-fx.ts, step 2), the bill (lib/domain/purchasing/purchase-bill-fx.ts, step 3)
 * and the order page's prepayment panel.
 *
 * THE INTERLOCK, ON READ TOO: while `PURCHASE_EVENT_FX_STEPS_COMPLETE` is false the switch reads OFF whatever is stored, so a value written around the
 * turn-on refusal (a database edit, a restore) cannot put a half-installed policy into effect. The interlock is now released (true), so a stored `true` DOES
 * read as on here; the turn-on checks therefore also run when `settings:set` re-asserts `true` over a stored `true` (scripts/settings-cli.ts), and
 * a stored `true` written around the CLI is verified with `settings:set --value true --env-file ...` (a pass records an audit entry); if that is refused the
 * switch is STILL ON, and `settings:set --value false` turns it off. `purchaseEventFxOnWithoutAudit` flags such a value, and an audit row that does not belong to the stored value or this installation (the Xero readiness screen, settings:get).
 */
type SettingReadClient = { setting: { findUnique(args: { where: { key: string }; select: { value: true } }): Promise<{ value: string } | null> } }

let stepsCompleteOverrideForTests: boolean | null = null

/** TESTS ONLY: force the interlock (true: installed; false: a build before the last step, so the switch reads off). `null` restores the real interlock. */
export function setPurchaseEventFxStepsCompleteForTests(value: boolean | null): void {
  stepsCompleteOverrideForTests = value
}

export async function isPurchaseEventFxEnabled(client: SettingReadClient): Promise<boolean> {
  if (!(stepsCompleteOverrideForTests ?? PURCHASE_EVENT_FX_STEPS_COMPLETE)) return false
  const row = await client.setting.findUnique({ where: { key: PURCHASE_EVENT_FX_SWITCH_KEY }, select: { value: true } })
  return row?.value === 'true'
}

type AuditedReadClient = SettingReadClient & {
  activityLog: { findFirst(args: Record<string, unknown>): Promise<{ metadata: unknown } | null> }
  $queryRaw?: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>
}

/**
 * Whether the switch is ON with no settings:set audit entry that verified THIS stored value on THIS installation: a value written around the command, which the
 * turn-on checks never saw. The newest audit row must (1) end in `true`, and (2) carry the stamp the command writes (`settingVersion`, `installation`: see
 * `readSwitchVersionStamp`) matching what is stored now. A change made another way (SQL, a flip to false and back, a settings screen) gives the row a new
 * version, and a restore from another installation brings an audit row with another database stamp or none: both warn. An audit row written before the stamp
 * existed warns too, until `settings:set --value true --env-file ...` re-asserts it. When the client cannot read the stamp (a test fake), only (1) applies.
 * Advisory only: the readiness warning and `settings:get`; the per-bill hold check is separate.
 */
export async function purchaseEventFxOnWithoutAudit(client: AuditedReadClient): Promise<boolean> {
  if (!(await isPurchaseEventFxEnabled(client))) return false
  const audit = await client.activityLog.findFirst({
    where: { entityType: 'SETTING', entityId: PURCHASE_EVENT_FX_SWITCH_KEY, action: SWITCH_AUDIT_ACTION },
    orderBy: { createdAt: 'desc' },
    select: { metadata: true },
  })
  const meta = (audit?.metadata ?? {}) as Record<string, unknown>
  if (meta.newValue !== 'true') return true
  if (typeof client.$queryRaw !== 'function') return false
  const now = await readSwitchVersionStamp(client, PURCHASE_EVENT_FX_SWITCH_KEY)
  if (now.row === null) return true
  return meta.settingVersion !== now.row || (now.database !== null && meta.installation !== now.database)
}
