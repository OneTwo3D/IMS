import { pathToFileURL } from 'node:url'

import {
  SWITCH_BY_MAX,
  SWITCH_REASON_MAX,
  readSwitch,
  resolveSwitchKey,
  validateSwitchValue,
  writeSwitch,
  adminRefusal,
  crossKeyRefusal,
  type SwitchDefinition,
  type SwitchWriteClient,
} from '@/lib/domain/settings/system-switches'
import { CART_FREE_SHIPPING_METHODS_KEY, parseFreeShippingMethods } from '@/lib/domain/cart/quote/free-shipping'
import { parseEuFeeSettings } from '@/lib/domain/cart/quote/steps/duty-fees'
import { CART_EU_FEE_SETTINGS_KEY } from '@/lib/domain/cart/settings'
import { CART_CURRENCY_SURCHARGES_KEY, parseSurcharges } from '@/lib/domain/cart/quote/shop-rate'

/**
 * `npm run settings:get -- --key <k>`   read only: the stored value, the default, the last audit entry and who wrote it.
 * `npm run settings:set -- --key <k> --value <v> --by <name> --reason "<text>" [--yes]`
 *     without --yes: a dry run showing the current and proposed values, writing nothing;
 *     with --yes: the settings row and an activity-log entry (who, why, old, new) in ONE transaction, then a read-back.
 *
 * The Mintsoft supplier switches are ADMIN with a fresh sign-in in the screen. A shell has no session, so ADMIN authority is ASSUMED from shell
 * access, and writing one needs --confirm-admin as well as --yes; the audit entry records the operator (--by) and that ADMIN was assumed.
 *
 * The JSON-valued settings are checked by their readers' own parsers and stored as parsed and written out again.
 *
 * Only the allowlisted system-managed switches in lib/domain/settings/system-switches.ts; credentials are refused. Never prints a secret.
 * Exit codes: 0 ok, 3 usage or refused input, 5 failed.
 */

type Logger = Pick<typeof console, 'log' | 'error'>
type CliDb = SwitchWriteClient & Parameters<typeof readSwitch>[0] & { organisation?: unknown }

/** The reader's parser of each JSON-valued setting. A key without one here has every value refused. */
async function jsonParser(def: SwitchDefinition, db: CliDb): Promise<((value: string) => boolean) | undefined> {
  if (def.key === CART_EU_FEE_SETTINGS_KEY) return (value) => parseEuFeeSettings(value).ok
  if (def.key === CART_FREE_SHIPPING_METHODS_KEY) return (value) => parseFreeShippingMethods(value).ok
  if (def.key !== CART_CURRENCY_SURCHARGES_KEY) return undefined
  const { resolveBaseCurrencyCode } = await import('@/lib/base-currency')
  const baseCurrency = await resolveBaseCurrencyCode(db as unknown as Parameters<typeof resolveBaseCurrencyCode>[0])
  return (value) => parseSurcharges(value, baseCurrency).ok
}

export type SettingsCliOptions = {
  mode: 'get' | 'set'
  argv?: string[]
  db?: CliDb
  stdout?: Pick<Logger, 'log'>
  stderr?: Pick<Logger, 'error'>
  disconnect?: () => Promise<void>
  /** Test seam for the storefront e-mail turn-on interlock (environment, clock, the store's native e-mail read). Absent = the live ones. */
  interlock?: import('@/lib/domain/storefront-customer-email/switch-on-interlock').InterlockDeps
  /** Test seam for the stock-adjustment turn-on interlock's accounting read. Absent = the live settings and posting verdict. */
  stockAdjustment?: import('@/lib/domain/inventory/stock-adjustment-switch-on').StockAdjustmentSwitchOnDeps
}

const NO_DATABASE_URL = 'DATABASE_URL is not set in this command\'s environment, so there is no database to connect to. Nothing was read or written. '
  + '--env-file does not load that environment (settings:set only reads it to check the purchase_event_fx_rates_enabled turn-on; settings:get does not accept it). '
  + 'Load the installation env file into the shell and run the command again: (set -a; . <env file>; set +a; npm run settings:get -- --key <key>).'

export async function runSettingsCli(options: SettingsCliOptions): Promise<number> {
  const stdout = options.stdout ?? console
  const stderr = options.stderr ?? console
  const args = options.argv ?? process.argv.slice(2)
  const usage = options.mode === 'get'
    ? 'Usage: npm run settings:get -- --key <key>'
    : 'Usage: npm run settings:set -- --key <key> --value <value> --by <name> --reason "<text>" [--env-file <installation env file>] [--yes] [--confirm-admin]'

  const values: Record<string, string> = {}
  let yes = false
  let confirmAdmin = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--yes' && options.mode === 'set') { yes = true; continue }
    if (arg === '--confirm-admin' && options.mode === 'set') { confirmAdmin = true; continue }
    const allowed = options.mode === 'get' ? ['--key'] : ['--key', '--value', '--by', '--reason', '--env-file']
    if (!allowed.includes(arg)) { stderr.error(usage); return 3 }
    const value = args[i + 1]
    if (value === undefined || (value.startsWith('--') && arg !== '--reason') || arg.slice(2) in values) { stderr.error(usage); return 3 }
    values[arg.slice(2)] = value
    i += 1
  }

  const resolved = resolveSwitchKey(values.key)
  if (!resolved.ok) { stderr.error(resolved.error); return 3 }
  const def = resolved.def

  let proposed = ''
  let by = ''
  let reason = ''
  if (options.mode === 'set') {
    if (values.value === undefined) { stderr.error(usage); return 3 }
    // A JSON value is checked further down: one of its parsers needs the base currency, from the database.
    if (def.kind !== 'json') {
      const valid = validateSwitchValue(def, values.value)
      if (!valid.ok) { stderr.error(valid.error); return 3 }
      proposed = valid.value
    }
    by = (values.by ?? '').trim()
    reason = (values.reason ?? '').trim()
    if (!by || by.length > SWITCH_BY_MAX || by.includes('@')) { stderr.error(`--by must be a name (1-${SWITCH_BY_MAX} characters, not an e-mail address).`); return 3 }
    if (!reason || reason.length > SWITCH_REASON_MAX) { stderr.error(`--reason is required (1-${SWITCH_REASON_MAX} characters).`); return 3 }
  }

  // --env-file never loads a file into this command (it is only read for one switch's turn-on check), so without the variable there is no database.
  // Said here because the failed connection further down can only report an error class.
  if (!options.db && !process.env.DATABASE_URL) {
    stderr.error(NO_DATABASE_URL)
    return 3
  }

  try {
    const db = options.db ?? ((await import('@/lib/db')).db as unknown as CliDb)
    if (def.kind === 'json' && options.mode === 'set') {
      const valid = validateSwitchValue(def, values.value!, await jsonParser(def, db))
      if (!valid.ok) { stderr.error(valid.error); return 3 }
      proposed = valid.value
    }
    const current = await readSwitch(db, def)
    if (options.mode === 'get') {
      const unreadable = def.kind === 'json' && current.stored !== null && !(await jsonParser(def, db))?.(current.stored)
      stdout.log(`${def.key}`)
      stdout.log(`  stored:    ${current.stored === null ? '(no row)' : current.stored}`)
      stdout.log(`  effective: ${unreadable ? 'none: the stored value is not valid, so the reader treats it as not known' : current.effective}`)
      stdout.log(`  default:   ${current.defaultValue}`)
      const a = current.lastAudit
      stdout.log(a
        ? `  last audit: ${a.at.toISOString()} by ${a.by ?? 'unknown'}: ${a.oldValue ?? '(unset)'} -> ${a.newValue ?? '?'} (${a.reason ?? 'no reason recorded'})`
        : '  last audit: none (never set through settings:set)')
      if (def.turnOnInterlock === 'purchase-fx-bill-writer' && current.stored === 'true' && await (await import('@/lib/domain/purchasing/purchase-event-fx-settings')).purchaseEventFxOnWithoutAudit(db as never)) {
        stdout.log(`  WARNING: ${def.key} is ON and in effect, but no settings:set audit entry verified this stored value on this installation (it was written around the command, changed since, or restored from another installation), so the turn-on checks have not run for it. Run \`settings:set --value true --env-file <the installation env file>\` to run them and record an audit entry; if it is refused, the switch is still ON: turn it off with --value false.`)
      }
      return 0
    }

    // A refusal to turn a switch ON, over a `true` that is already stored: the switch is still ON and in effect, and nothing was changed. Say so (the
    // refusal text alone reads as "it is off") and name the way to turn it off.
    const stillOn = (message: string): string => current.stored === 'true' && proposed === 'true'
      ? `${def.key} is CURRENTLY ON and in effect (a \`true\` is already stored); this refusal changed nothing. ${message} To turn it off now, run the same command with --value false.`
      : message
    const refusal = await crossKeyRefusal(db, def, proposed)
    if (refusal) { stderr.error(stillOn(refusal)); return 3 }
    if (def.turnOnInterlock === 'storefront-customer-email' && proposed === 'true' && current.stored !== 'true') {
      // Turning customer e-mail for storefront orders ON: refused unless step W is live and WooCommerce's native e-mails are off (the same rule as the screen).
      const { storefrontEmailSwitchOnRefusal } = await import('@/lib/domain/storefront-customer-email/switch-on-interlock')
      const interlock = await storefrontEmailSwitchOnRefusal(options.interlock)
      if (interlock) { stderr.error(interlock); return 3 }
    }
    // Also when a `true` is already stored: the interlock is released, so a `true` written around this command (a database edit, a restore) reads as on;
    // re-asserting it here runs the bill-writer check rather than skipping it as a no-op.
    let turnOnChecksPassed = false
    if (def.turnOnInterlock === 'purchase-fx-bill-writer' && proposed === 'true') {
      const { purchaseFxSwitchOnRefusal } = await import('@/lib/domain/purchasing/purchase-event-fx-switch-on')
      // Judged on the installation's env file (the one the application's service runs with) only; --env-file is mandatory here.
      let installationEnv: Record<string, string> | null = null
      if (values['env-file'] !== undefined) {
        const { readEnvFile } = await import('./lib/first-load-apply-files')
        const file = readEnvFile(values['env-file'])
        if (!file.ok) { stderr.error(`--env-file: ${file.problem}. Nothing was written.`); return 3 }
        installationEnv = file.env
      }
      const writer = purchaseFxSwitchOnRefusal({ installationEnv })
      if (writer) { stderr.error(stillOn(writer)); return 3 }
      turnOnChecksPassed = true
    }
    // Turning the condition check on returns ON: refused while any quarantine warehouse still looks sellable, here (the dry run too) and again
    // inside the write transaction.
    let turnOnTxCheck: ((tx: unknown) => Promise<string | null>) | undefined
    let advisories: string[] = []
    if (def.turnOnInterlock === 'quarantine-warehouses' && proposed === 'true' && current.stored !== 'true') {
      const { quarantineSwitchOnRefusal } = await import('@/lib/domain/inventory/quarantine-warehouse')
      type InterlockClient = Parameters<typeof quarantineSwitchOnRefusal>[0]
      const interlock = await quarantineSwitchOnRefusal(db as unknown as InterlockClient)
      if (interlock) { stderr.error(interlock); return 3 }
      turnOnTxCheck = (tx) => quarantineSwitchOnRefusal(tx as InterlockClient)
    }
    if (def.turnOnInterlock === 'stock-adjustment-reasons' && proposed === 'true' && current.stored !== 'true') {
      const { stockAdjustmentSwitchOnRefusal } = await import('@/lib/domain/inventory/stock-adjustment-switch-on')
      type ReasonClient = Parameters<typeof stockAdjustmentSwitchOnRefusal>[0]
      const interlock = await stockAdjustmentSwitchOnRefusal(db as unknown as ReasonClient, options.stockAdjustment)
      if (interlock) { stderr.error(interlock); return 3 }
      turnOnTxCheck = (tx) => stockAdjustmentSwitchOnRefusal(tx as ReasonClient, options.stockAdjustment)
      const { stockAdjustmentSwitchOnAdvisories } = await import('@/lib/domain/inventory/stock-adjustment-switch-on')
      advisories = await stockAdjustmentSwitchOnAdvisories(db as unknown as ReasonClient)
    }
    if (def.adminOnly && yes && !confirmAdmin) { stderr.error(adminRefusal(def)); return 3 }
    if (!yes) {
      if (def.adminOnly) stdout.log(`${def.key} ${def.noScreen ? 'is an ADMIN setting and has no settings screen' : 'is an ADMIN switch in the screen'}; writing it needs --yes --confirm-admin (ADMIN authority is assumed from shell access).`)
      stdout.log(`Dry run. ${def.key}: current ${current.stored === null ? `(no row, default ${def.defaultValue})` : current.stored}, proposed ${proposed}${current.stored === proposed ? (def.turnOnInterlock === 'purchase-fx-bill-writer' && proposed === 'true' ? ' (no change; the checks passed, and --yes records an audit entry of the re-assertion)' : ' (no change)') : ''}.`)
      stdout.log(`By ${by}: ${reason}`)
      for (const line of advisories) stdout.log(line)
      stdout.log('Nothing written; add --yes to apply.')
      return 0
    }
    const result = await writeSwitch(db, { def, value: proposed, by, reason, adminConfirmed: confirmAdmin, turnOnTxCheck, turnOnChecksPassed })
    if (!result.ok) { stderr.error(result.error); return 3 }
    if (!result.changed && result.audited) { stdout.log(`${def.key} is already ${proposed} and stays ${proposed}: the turn-on checks passed, no value changed, and an audit entry of this re-assertion was written.`); return 0 }
    if (!result.changed) { stdout.log(`${def.key} is already ${proposed}; nothing written, no audit entry added.`); return 0 }
    const back = await readSwitch(db, def)
    if (back.stored !== proposed) { stderr.error(`Read-back of ${def.key} returned a different value than was written.`); return 5 }
    stdout.log(`Set ${def.key}: ${result.oldValue ?? '(unset)'} -> ${back.stored}. Audit entry written; read back OK.`)
    return 0
  } catch (error) {
    // Never print the error object: it can carry connection details. The message class is enough to act on.
    stderr.error(`The switch could not be ${options.mode === 'get' ? 'read' : 'set'}${error instanceof Error && error.name ? ` (${error.name})` : ''}. Nothing was committed.`)
    return 5
  } finally {
    if (options.disconnect) await options.disconnect()
    else if (!options.db) {
      const { db } = await import('@/lib/db')
      await db.$disconnect()
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2] === 'get' ? 'get' : 'set'
  runSettingsCli({ mode, argv: process.argv.slice(3) }).then((code) => process.exit(code), () => process.exit(5))
}
