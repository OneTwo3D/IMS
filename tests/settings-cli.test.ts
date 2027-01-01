import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runSettingsCli } from '../scripts/settings-cli'
import { SYSTEM_SWITCH_KEYS, validateSwitchValue, findSwitch } from '../lib/domain/settings/system-switches'
import { REFUND_DELETE_SETTING, refundDeleteEnabledFromSetting } from '../lib/domain/sales/refund-delete-policy'
import { REFUND_RETURNS_IN_TRANSIT_SETTING } from '../lib/domain/sales/return-expectation'
import { COUPON_DISCOUNT_ENABLED_AT_KEY, COUPON_DISCOUNT_SWITCH_KEY, COUPON_RECLASS_JOURNALS_POSTED_KEY, COUPON_DEMO_CHECKS_PASSED_KEY } from '../lib/domain/accounting/coupon-discount-shape'
import { SENSITIVE_SETTING_KEYS } from '../lib/settings-store'

type Row = { value: string; v?: number }
/** `raw`: the fake answers the version-stamp queries like Postgres does (`xmin` of the row = a counter bumped by every write; the database name and oid). */
function fakeDb(initial: Record<string, string> = {}, opts: { failAudit?: boolean; raw?: { oid: string } } = {}) {
  let version = 0
  const settings = new Map<string, Row>(Object.entries(initial).map(([k, v]) => [k, { value: v, v: ++version }]))
  const audits: Array<{ data: Record<string, unknown> }> = []
  let transactions = 0
  const make = (s: Map<string, Row>, a: typeof audits) => ({
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => s.get(where.key) ?? null,
      upsert: async ({ where, create, update }: { where: { key: string }; create: Row; update: Row }) => { s.set(where.key, { ...(s.has(where.key) ? update : create), v: ++version }) },
      deleteMany: async ({ where }: { where: { key: string } }) => { s.delete(where.key) },
    },
    ...(opts.raw ? {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join('').includes('xmin')) { const r = s.get(String(values[0])); return r ? [{ v: String(r.v) }] : [] }
        return [{ name: 'ims', oid: opts.raw!.oid }]
      },
    } : {}),
    activityLog: {
      create: async (args: { data: Record<string, unknown> }) => { if (opts.failAudit) throw new Error('audit down'); a.push(args) },
      findFirst: async () => {
        const last = [...a].reverse()[0]
        return last ? { createdAt: new Date('2026-11-19T10:00:00Z'), metadata: last.data.metadata } : null
      },
    },
  })
  // The base currency, which the surcharge parser needs.
  const live = { ...make(settings, audits), organisation: { findFirst: async () => ({ baseCurrency: 'GBP' }) } }
  return {
    settings, audits, get transactions() { return transactions },
    /** A write that bypasses the command (SQL, a restore): the stored value changes and so does the row's version. */
    sqlSet(key: string, value: string) { settings.set(key, { value, v: ++version }) },
    db: {
      ...live,
      $transaction: async <T,>(fn: (tx: ReturnType<typeof make>) => Promise<T>) => {
        transactions += 1
        const s = new Map(settings); const a = [...audits]
        const result = await fn(make(s, a))
        settings.clear(); for (const [k, v] of s) settings.set(k, v)
        audits.length = 0; audits.push(...a)
        return result
      },
    },
  }
}

/**
 * The installation env file the purchase FX bill-writer interlock reads (mandatory): by default one where the producer-side hold is set and not enforced
 * (IMS writes the bills). Mode 600, owned by the running account; removed after the file.
 */
const ENV_DIR = mkdtempSync(join(tmpdir(), 'pfx-envfile-'))
const HOLD_NOT_ENFORCED_FILE = join(ENV_DIR, 'ims.env')
writeFileSync(HOLD_NOT_ENFORCED_FILE, 'PRODUCER_HOLD_ENFORCED_DESTINATIONS=\n', { mode: 0o600 })
after(() => rmSync(ENV_DIR, { recursive: true, force: true }))
async function run(mode: 'get' | 'set', argv: string[], f = fakeDb(), interlock?: Parameters<typeof runSettingsCli>[0]['interlock'], stockAdjustment?: Parameters<typeof runSettingsCli>[0]['stockAdjustment']) {
  const out: string[] = []; const err: string[] = []
  const code = await runSettingsCli({ mode, argv, db: f.db as never, ...(interlock ? { interlock } : {}), ...(stockAdjustment ? { stockAdjustment } : {}), stdout: { log: (m: string) => out.push(m) }, stderr: { error: (m: string) => err.push(m) }, disconnect: async () => {} })
  return { code, out: out.join('\n'), err: err.join('\n'), f }
}
const SET = ['--by', 'jan', '--reason', 'switchover step M']

test('allowlist contains exactly the switches that exist on development, and none is a credential', () => {
  assert.deepEqual([...SYSTEM_SWITCH_KEYS].sort(), [
    'cart_comparison_enabled', 'cart_comparison_max_orders_per_run', 'cart_comparison_trade_roles', 'cart_currency_surcharges', 'cart_duty_daily_call_budget', 'cart_duty_ddp_countries', 'cart_duty_include_handling', 'cart_duty_live_alert_calls', 'cart_duty_preferential_rates', 'cart_duty_timeout_ms', 'cart_duty_transport_mode', 'cart_engine_enabled', 'cart_eu_fee_settings', 'cart_free_shipping_methods', 'cart_payment_provider', 'cart_shipping_daily_call_budget', 'cart_shipping_timeout_ms', 'customer_language_enabled', 'first_load_mintsoft_archive_enabled', 'ims_credit_note_pdf_enabled', 'ims_invoice_pdf_enabled', 'landed_cost_floor_cogs_enabled', 'mintsoft_align_up_requires_receipt_evidence', 'mintsoft_asn_send_supplier_enabled', 'mintsoft_asn_supplier_required', 'mintsoft_parent_sku_delete_enabled', 'mintsoft_product_parity_enabled', 'mintsoft_supplier_create_enabled', 'mobile_api_enabled', 'prestart_refund_booking_enabled', 'prestart_refund_divert_historical_enabled', 'prestart_refund_ims_is_master', 'product_editor_enabled', 'product_import_picture_hosts', 'product_translation_daily_budget_usd', 'product_translation_enabled', 'product_translation_input_usd_per_mtok', 'product_translation_model', 'product_translation_output_usd_per_mtok', 'purchase_event_fx_rates_enabled', 'refund_delete_enabled', 'refund_returns_in_transit_enabled', 'return_case_late_goods_days', 'return_case_late_unanswered_days', 'return_case_late_unpaid_days', 'return_cases_enabled', 'return_condition_check_enabled', 'sales_order_discount_tax_apportion_enabled', 'stock_adjustment_reason_cost_required', 'stock_adjustment_release_reserved', 'storefront_customer_email_enabled', 'trackship_refire_enabled', 'wc_invoice_document_enabled', 'wc_invoice_note_enabled', 'wc_order_amendment_unpaid_rewrite_enabled', 'wc_order_amendment_write_enabled', 'wc_prestart_refund_tasks_enabled', 'wc_refund_credit_note_parity_enabled', 'wc_release_unpaid_pending_reservations_enabled', 'wc_withdrawal_outcome_enabled', 'wms_despatch_date_enabled', 'wms_despatch_quantity_check_enabled', 'wms_merge_candidate_mode', 'wms_merge_hold_enabled', 'wms_mixed_warehouse_push_enabled', 'wms_refund_remainder_task_enabled', 'wms_sku_rename_remap_enabled', 'xero_coupon_demo_checks_passed', 'xero_coupon_discount_account_enabled', 'xero_coupon_reclass_journals_posted', 'xero_credit_note_allocation_enabled', 'xero_credit_note_duplicate_check_enabled', 'xero_defer_unpaid_invoiced_revenue_enabled', 'xero_parallel_draft_invoice_prefix', 'xero_parallel_draft_sales_invoices_enabled', 'xero_refund_payment_cash_out_date_enabled', 'xero_store_credit_settlement_enabled',
  ])
  for (const k of SYSTEM_SWITCH_KEYS) assert.equal(SENSITIVE_SETTING_KEYS.has(k), false)
})

test('the comparison switch refuses to turn on while the engine is off', async () => {
  const argv = ['--key', 'cart_comparison_enabled', '--value', 'true', ...SET, '--yes', '--confirm-admin']
  const refused = await run('set', argv)
  assert.equal(refused.code, 3)
  assert.match(refused.err, /cart_engine_enabled/)
  assert.equal(refused.f.transactions, 0)
  assert.equal(refused.f.settings.size, 0)
  const ok = await run('set', argv, fakeDb({ cart_engine_enabled: 'true' }))
  assert.equal(ok.code, 0, ok.err)
  assert.equal(ok.f.settings.get('cart_comparison_enabled')!.value, 'true')
})

test('the EU fee settings are stored as checked JSON, and anything else is refused', async () => {
  const set = (value: string) => run('set', ['--key', 'cart_eu_fee_settings', '--value', value, ...SET, '--yes', '--confirm-admin'])
  const ok = await set('{ "uhfOverThreshold": "dutify" }')
  assert.equal(ok.code, 0, ok.err)
  assert.equal(ok.f.settings.get('cart_eu_fee_settings')!.value, '{"uhfOverThreshold":"dutify"}')
  for (const value of ['', '[]', '{"misspelt":1}', '{"dutyPerUnit":3}']) assert.equal((await set(value)).code, 3, value)
})

test('the comparison settings: a cap from 1 to 200, and role slugs separated by commas', async () => {
  const set = (key: string, value: string) => run('set', ['--key', key, '--value', value, ...SET, '--yes', '--confirm-admin'])
  assert.equal((await set('cart_comparison_max_orders_per_run', '200')).code, 0)
  for (const value of ['0', '201', '2.5', 'x']) assert.equal((await set('cart_comparison_max_orders_per_run', value)).code, 3, value)
  const roles = await set('cart_comparison_trade_roles', ' wholesale, trade-b ')
  assert.equal(roles.code, 0, roles.err)
  assert.equal(roles.f.settings.get('cart_comparison_trade_roles')!.value, 'wholesale,trade-b')
  for (const value of ['a b', 'a;b']) assert.equal((await set('cart_comparison_trade_roles', value)).code, 3, value)
})

test('the cart payment provider is none or the dummy, and needs the admin confirmation', async () => {
  const set = (value: string) => run('set', ['--key', 'cart_payment_provider', '--value', value, ...SET, '--yes', '--confirm-admin'])
  for (const value of ['dummy', '']) {
    const ok = await set(value)
    assert.deepEqual([ok.code, ok.f.settings.get('cart_payment_provider')?.value], [0, value], ok.err)
  }
  for (const value of ['stripe', 'Dummy', 'dummy,x']) assert.equal((await set(value)).code, 3, value)
  const unconfirmed = await run('set', ['--key', 'cart_payment_provider', '--value', 'dummy', ...SET, '--yes'])
  assert.equal(unconfirmed.code, 3)
  assert.equal(unconfirmed.f.settings.get('cart_payment_provider'), undefined)
})

test('the engine switch refuses to turn off while the comparison switch is on', async () => {
  const argv = ['--key', 'cart_engine_enabled', '--value', 'false', ...SET, '--yes', '--confirm-admin']
  const refused = await run('set', argv, fakeDb({ cart_engine_enabled: 'true', cart_comparison_enabled: 'true' }))
  assert.equal(refused.code, 3)
  assert.match(refused.err, /cart_comparison_enabled/)
  assert.equal(refused.f.transactions, 0)
  assert.equal(refused.f.settings.get('cart_engine_enabled')!.value, 'true')
  const ok = await run('set', argv, fakeDb({ cart_engine_enabled: 'true', cart_comparison_enabled: 'false' }))
  assert.equal(ok.code, 0, ok.err)
  assert.equal(ok.f.settings.get('cart_engine_enabled')!.value, 'false')
})

// [mutation: the first-load archive switch defaults on, or is not ADMIN] (it lets an operator command write to the LIVE warehouse)
test('the first-load archive write switch is off by default and ADMIN: --yes alone is refused', async () => {
  const def = findSwitch('first_load_mintsoft_archive_enabled')!
  assert.equal(def.defaultValue, 'false')
  assert.equal(def.adminOnly, true)
  const refused = await run('set', ['--key', 'first_load_mintsoft_archive_enabled', '--value', 'true', ...SET, '--yes'])
  assert.equal(refused.code, 3)
  assert.match(refused.err, /--confirm-admin/)
})

test('value validation matches the readers: exact true/false, enum off|flag', () => {
  const b = findSwitch('wc_invoice_note_enabled')!
  for (const bad of ['TRUE', '1', 'yes', ' true', '']) assert.equal(validateSwitchValue(b, bad).ok, false, bad)
  assert.deepEqual(validateSwitchValue(b, 'true'), { ok: true, value: 'true' })
  const m = findSwitch('wms_merge_candidate_mode')!
  assert.deepEqual(validateSwitchValue(m, ' FLAG '), { ok: true, value: 'flag' })
  assert.equal(validateSwitchValue(m, 'hold').ok, false)
})

test('credential and unlisted keys are refused for get and set, and nothing is read or written', async () => {
  for (const key of ['wc_consumer_secret', 'mintsoft_api_key', 'xero_client_secret', 'company_name']) {
    for (const mode of ['get', 'set'] as const) {
      const r = await run(mode, ['--key', key, '--value', 'x', ...SET], fakeDb({ [key]: 'SECRET-VALUE' }))
      assert.equal(r.code, 3, `${mode} ${key}`)
      assert.ok(!r.err.includes('SECRET-VALUE') && !r.out.includes('SECRET-VALUE'))
      assert.equal(r.f.transactions, 0)
    }
  }
})

test('dry run is the default: shows current and proposed, writes nothing', async () => {
  const r = await run('set', ['--key', 'wc_invoice_note_enabled', '--value', 'true', ...SET], fakeDb({ wc_invoice_note_enabled: 'false' }))
  assert.equal(r.code, 0)
  assert.match(r.out, /current false, proposed true/)
  assert.equal(r.f.transactions, 0)
  assert.equal(r.f.settings.get('wc_invoice_note_enabled')!.value, 'false')
  assert.equal(r.f.audits.length, 0)
})

test('--yes upserts, writes one audit entry with who/why/old/new, reads back', async () => {
  const f = fakeDb()
  const r = await run('set', ['--key', 'trackship_refire_enabled', '--value', 'true', ...SET, '--yes'], f)
  assert.equal(r.code, 0, r.err)
  assert.equal(f.settings.get('trackship_refire_enabled')!.value, 'true')
  assert.equal(f.audits.length, 1)
  const data = f.audits[0].data as { entityType: string; entityId: string; action: string; metadata: Record<string, unknown> }
  assert.equal(data.entityType, 'SETTING'); assert.equal(data.entityId, 'trackship_refire_enabled'); assert.equal(data.action, 'system_switch_set')
  assert.deepEqual(data.metadata, { by: 'jan', reason: 'switchover step M', oldValue: null, newValue: 'true', via: 'settings:set' })
  assert.match(r.out, /read back OK/)
  const g = await run('get', ['--key', 'trackship_refire_enabled'], f)
  assert.match(g.out, /stored:    true/); assert.match(g.out, /default:   false/); assert.match(g.out, /by jan/)
})

test('a failed audit write rolls the setting back (one transaction)', async () => {
  const f = fakeDb({ wc_invoice_note_enabled: 'false' }, { failAudit: true })
  const r = await run('set', ['--key', 'wc_invoice_note_enabled', '--value', 'true', ...SET, '--yes'], f)
  assert.equal(r.code, 5)
  assert.equal(f.settings.get('wc_invoice_note_enabled')!.value, 'false')
})

test('cross-key rules: parent delete needs parity; merge hold needs flag mode; prerequisites cannot be pulled out from under them', async () => {
  let r = await run('set', ['--key', 'mintsoft_parent_sku_delete_enabled', '--value', 'true', ...SET, '--yes'])
  assert.equal(r.code, 3); assert.match(r.err, /mintsoft_product_parity_enabled/)
  assert.equal(r.f.transactions, 0)
  r = await run('set', ['--key', 'wms_merge_hold_enabled', '--value', 'true', ...SET, '--yes'], fakeDb({ wms_merge_candidate_mode: 'off' }))
  assert.equal(r.code, 3); assert.match(r.err, /wms_merge_candidate_mode/)
  const ok = await run('set', ['--key', 'wms_merge_hold_enabled', '--value', 'true', ...SET, '--yes'], fakeDb({ wms_merge_candidate_mode: 'flag' }))
  assert.equal(ok.code, 0, ok.err)
  const pull = await run('set', ['--key', 'wms_merge_candidate_mode', '--value', 'off', ...SET, '--yes'], fakeDb({ wms_merge_candidate_mode: 'flag', wms_merge_hold_enabled: 'true' }))
  assert.equal(pull.code, 3); assert.match(pull.err, /wms_merge_hold_enabled/)
  const pull2 = await run('set', ['--key', 'mintsoft_product_parity_enabled', '--value', 'false', ...SET, '--yes'], fakeDb({ mintsoft_product_parity_enabled: 'true', mintsoft_parent_sku_delete_enabled: 'true' }))
  assert.equal(pull2.code, 3)
})

test('the same cross-key rule is enforced inside the transaction, not only in the dry run', async () => {
  const f = fakeDb()
  const { writeSwitch } = await import('../lib/domain/settings/system-switches')
  const res = await writeSwitch(f.db as never, { def: findSwitch('mintsoft_parent_sku_delete_enabled')!, value: 'true', by: 'jan', reason: 'x' })
  assert.equal(res.ok, false)
  assert.equal(f.settings.size, 0)
})

test('--by must be a name, --reason is required, unknown flags and bad values are usage errors', async () => {
  const base = ['--key', 'wc_invoice_note_enabled', '--value', 'true']
  assert.equal((await run('set', [...base, '--reason', 'r'])).code, 3)
  assert.equal((await run('set', [...base, '--by', 'a@b.co', '--reason', 'r'])).code, 3)
  assert.equal((await run('set', [...base, '--by', 'jan'])).code, 3)
  assert.equal((await run('set', [...base, ...SET, '--bogus'])).code, 3)
  assert.equal((await run('set', ['--key', 'wc_invoice_note_enabled', '--value', 'TRUE', ...SET])).code, 3)
  assert.equal((await run('get', ['--key', 'wc_invoice_note_enabled', '--yes'])).code, 3)
})

test('an unchanged value writes nothing and adds no audit entry', async () => {
  const r = await run('set', ['--key', 'wc_invoice_note_enabled', '--value', 'true', ...SET, '--yes'], fakeDb({ wc_invoice_note_enabled: 'true' }))
  assert.equal(r.code, 0); assert.match(r.out, /nothing written/); assert.equal(r.f.audits.length, 0)
})

test('product_master_groups is refused by settings:set, with the sentence that names its writer, and nothing is stored', async () => {
  const r = await run('set', ['--key', 'product_master_groups', '--value', '{"content":"ims"}', ...SET, '--yes', '--confirm-admin'])
  assert.equal(r.code, 3)
  assert.match(r.err, /product master cut-over/)
  assert.equal(r.f.settings.size, 0)
  assert.equal(r.f.audits.length, 0)
})

const ASN_KEYS = ['mintsoft_supplier_create_enabled', 'mintsoft_asn_send_supplier_enabled', 'mintsoft_asn_supplier_required']

test('the supplier switches validate as the readers read them: exact true/false only', () => {
  for (const key of ASN_KEYS) {
    const def = findSwitch(key)!
    assert.equal(validateSwitchValue(def, 'true').ok, true)
    assert.equal(validateSwitchValue(def, 'false').ok, true)
    for (const bad of ['TRUE', '1', 'yes', ' true', '']) assert.equal(validateSwitchValue(def, bad).ok, false, `${key} accepted ${JSON.stringify(bad)}`)
  }
})

test('supplier switches are ADMIN in the screen: --yes alone is refused, --confirm-admin writes, and the audit records the assumption and the operator', async () => {
  const refused = await run('set', ['--key', 'mintsoft_asn_send_supplier_enabled', '--value', 'true', ...SET, '--yes'])
  assert.equal(refused.code, 3); assert.match(refused.err, /--confirm-admin/)
  assert.equal(refused.f.transactions, 0)
  assert.equal(refused.f.settings.size, 0)

  const dry = await run('set', ['--key', 'mintsoft_asn_send_supplier_enabled', '--value', 'true', ...SET])
  assert.equal(dry.code, 0); assert.match(dry.out, /--confirm-admin/); assert.equal(dry.f.transactions, 0)

  const ok = await run('set', ['--key', 'mintsoft_asn_send_supplier_enabled', '--value', 'true', ...SET, '--yes', '--confirm-admin'])
  assert.equal(ok.code, 0, ok.err)
  assert.equal(ok.f.settings.get('mintsoft_asn_send_supplier_enabled')!.value, 'true')
  const data = ok.f.audits[0]!.data
  assert.equal(data.level, 'WARNING')
  assert.deepEqual(data.metadata, { by: 'jan', reason: 'switchover step M', oldValue: null, newValue: 'true', via: 'settings:set', adminAuthorityAssumed: true })

  // A non-admin switch never needs the flag.
  const plain = await run('set', ['--key', 'wc_invoice_note_enabled', '--value', 'true', ...SET, '--yes'])
  assert.equal(plain.code, 0, plain.err)
  assert.equal((plain.f.audits[0]!.data.metadata as Record<string, unknown>).adminAuthorityAssumed, undefined)
})

test('the admin rule is enforced inside writeSwitch too, not only in the CLI', async () => {
  const f = fakeDb()
  const { writeSwitch } = await import('../lib/domain/settings/system-switches')
  const res = await writeSwitch(f.db as never, { def: findSwitch('mintsoft_supplier_create_enabled')!, value: 'true', by: 'jan', reason: 'x' })
  assert.equal(res.ok, false)
  assert.equal(f.settings.size, 0)
})

test('required needs send on; send cannot be turned off while required is on', async () => {
  const flags = ['--yes', '--confirm-admin']
  let r = await run('set', ['--key', 'mintsoft_asn_supplier_required', '--value', 'true', ...SET, ...flags])
  assert.equal(r.code, 3); assert.match(r.err, /mintsoft_asn_send_supplier_enabled/)
  assert.equal(r.f.transactions, 0)
  r = await run('set', ['--key', 'mintsoft_asn_supplier_required', '--value', 'true', ...SET, ...flags], fakeDb({ mintsoft_asn_send_supplier_enabled: 'false' }))
  assert.equal(r.code, 3)
  const ok = await run('set', ['--key', 'mintsoft_asn_supplier_required', '--value', 'true', ...SET, ...flags], fakeDb({ mintsoft_asn_send_supplier_enabled: 'true' }))
  assert.equal(ok.code, 0, ok.err)
  const pull = await run('set', ['--key', 'mintsoft_asn_send_supplier_enabled', '--value', 'false', ...SET, ...flags], fakeDb({ mintsoft_asn_send_supplier_enabled: 'true', mintsoft_asn_supplier_required: 'true' }))
  assert.equal(pull.code, 3); assert.match(pull.err, /mintsoft_asn_supplier_required/)
  // With required off, send may be turned off; create has no prerequisite either way.
  const off = await run('set', ['--key', 'mintsoft_asn_send_supplier_enabled', '--value', 'false', ...SET, ...flags], fakeDb({ mintsoft_asn_send_supplier_enabled: 'true', mintsoft_asn_supplier_required: 'false' }))
  assert.equal(off.code, 0, off.err)
  const create = await run('set', ['--key', 'mintsoft_supplier_create_enabled', '--value', 'true', ...SET, ...flags])
  assert.equal(create.code, 0, create.err)
})

test('the registry keys equal the connector constants the readers use', async () => {
  const c = await import('../lib/connectors/mintsoft/suppliers/settings')
  assert.deepEqual([...ASN_KEYS].sort(), [c.MINTSOFT_SUPPLIER_CREATE_SETTING, c.MINTSOFT_ASN_SEND_SUPPLIER_SETTING, c.MINTSOFT_ASN_SUPPLIER_REQUIRED_SETTING].sort())
})

// o3d-pdnzu item 4 and 6: the storefront customer e-mail switch in the CLI: interlocked, and stamped with its switch-on instant.
const SF = ['--key', 'storefront_customer_email_enabled', '--value', 'true', ...SET, '--yes']
const W_LIVE = { env: { WC_WRITES_LIVE_FROM: '2026-12-08T00:00:00Z' }, now: new Date('2026-12-20T12:00:00Z') }
const nativeOff = async () => ({ ok: true as const, enabled: { customer_processing_order: false, customer_completed_order: false, customer_refunded_order: false } })

test('storefront e-mail switch: refused before step W and while a native e-mail is on or unreadable, in the dry run and with --yes; nothing is written (MUTATION: drop the interlock => red)', async () => {
  for (const [name, interlock] of [
    ['step W unset', { env: {}, now: W_LIVE.now, readNativeEmail: nativeOff }],
    ['native processing on', { ...W_LIVE, readNativeEmail: async () => ({ ok: true as const, enabled: { customer_processing_order: true, customer_completed_order: false, customer_refunded_order: false } }) }],
    ['native unreadable', { ...W_LIVE, readNativeEmail: async () => ({ ok: false as const }) }],
  ] as const) {
    for (const extra of [[], ['--yes']]) {
      const f = fakeDb()
      const r = await run('set', ['--key', 'storefront_customer_email_enabled', '--value', 'true', ...SET, ...extra], f, interlock as never)
      assert.equal(r.code, 3, `${name} ${extra.join(' ')}: ${r.err}`)
      assert.match(r.err, /Cannot turn on customer e-mail for storefront orders/)
      assert.equal(f.settings.size, 0, name)
      assert.equal(f.audits.length, 0, name)
    }
  }
})

test('storefront e-mail switch: with step W live and both native e-mails off it is set, and the switch-on instant is recorded in the same transaction (MUTATION: no stamp => red)', async () => {
  const f = fakeDb()
  const before = Date.now()
  const r = await run('set', SF, f, { ...W_LIVE, readNativeEmail: nativeOff })
  assert.equal(r.code, 0, r.err)
  assert.equal(f.settings.get('storefront_customer_email_enabled')?.value, 'true')
  const stamp = f.settings.get('storefront_customer_email_enabled_at')?.value
  assert.ok(stamp && Date.parse(stamp) >= before && Date.parse(stamp) <= Date.now(), stamp)
  assert.equal(f.transactions, 1, 'one transaction')
  // turning it OFF is never interlocked, and CLEARS the stamp (a later switch-on by a direct write must not inherit it) (MUTATION: keep the stamp => red)
  const off = await run('set', ['--key', 'storefront_customer_email_enabled', '--value', 'false', ...SET, '--yes'], f, { env: {}, now: W_LIVE.now, readNativeEmail: async () => { throw new Error('must not be asked') } })
  assert.equal(off.code, 0, off.err)
  assert.equal(f.settings.get('storefront_customer_email_enabled')?.value, 'false')
  assert.equal(f.settings.has('storefront_customer_email_enabled_at'), false, 'the stamp is cleared on off')
  // an already-on switch is not a transition: no interlock, no new stamp
  const again = await run('set', SF, fakeDb({ storefront_customer_email_enabled: 'true', storefront_customer_email_enabled_at: '2026-12-09T00:00:00.000Z' }), { env: {}, now: W_LIVE.now, readNativeEmail: async () => { throw new Error('must not be asked') } })
  assert.equal(again.code, 0, again.err)
  assert.match(again.out, /already true/)
})

test('the storefront e-mail registry keys equal the constants the readers use', async () => {
  const c = await import('../lib/domain/storefront-customer-email/constants')
  const sw = await import('../lib/domain/settings/system-switches')
  assert.equal(sw.STOREFRONT_EMAIL_SWITCH_KEY, c.STOREFRONT_CUSTOMER_EMAIL_SETTING_KEY)
  assert.equal(sw.STOREFRONT_EMAIL_ENABLED_AT_KEY, c.STOREFRONT_CUSTOMER_EMAIL_ENABLED_AT_KEY)
})

// o3d-hqvrp.51: per-event FX rates for purchasing. Off by default, ADMIN, and refused on while Xero sync is on and an account the variances post to is unmapped.
test('purchase_event_fx_rates_enabled: off by default and ADMIN; its account keys are the Xero connector\'s', async () => {
  const def = findSwitch('purchase_event_fx_rates_enabled')!
  assert.equal(def.defaultValue, 'false')
  assert.equal(def.adminOnly, true)
  const { XERO_SETTING_KEYS } = await import('../lib/connectors/xero/settings')
  const { PURCHASE_PRICE_VARIANCE_ACCOUNT_KEY, REALISED_FX_ACCOUNT_KEY } = await import('../lib/domain/settings/system-switches')
  assert.ok(XERO_SETTING_KEYS.includes(PURCHASE_PRICE_VARIANCE_ACCOUNT_KEY))
  assert.ok(XERO_SETTING_KEYS.includes(REALISED_FX_ACCOUNT_KEY))
  assert.deepEqual(def.requiresMappedSettings!.settings.map((s) => s.key), [REALISED_FX_ACCOUNT_KEY, PURCHASE_PRICE_VARIANCE_ACCOUNT_KEY])
  const { isPurchaseEventFxEnabled } = await import('../lib/domain/purchasing/purchase-event-fx-settings')
  const reader = (value: string | null) => ({ setting: { findUnique: async () => (value === null ? null : { value }) } })
  assert.equal(await isPurchaseEventFxEnabled(reader(null)), false)
  for (const off of ['false', 'TRUE', '1', ' true']) assert.equal(await isPurchaseEventFxEnabled(reader(off)), false, off)
  // The interlock is released: a stored 'true' reads on. A build before the release (the override) reads off whatever is stored.
  assert.equal(await isPurchaseEventFxEnabled(reader('true')), true)
  const { setPurchaseEventFxStepsCompleteForTests } = await import('../lib/domain/purchasing/purchase-event-fx-settings')
  setPurchaseEventFxStepsCompleteForTests(false)
  try {
    assert.equal(await isPurchaseEventFxEnabled(reader('true')), false, 'interlock not complete: off')
  } finally {
    setPurchaseEventFxStepsCompleteForTests(null)
  }
})

const FX_ON = ['--key', 'purchase_event_fx_rates_enabled', '--value', 'true', ...SET, '--env-file', HOLD_NOT_ENFORCED_FILE, '--yes', '--confirm-admin']
const FX_ON_NO_FILE = ['--key', 'purchase_event_fx_rates_enabled', '--value', 'true', ...SET, '--yes', '--confirm-admin']

/** The interlock (LOW-18) is released in the shipped build; this helper sets the definition's own `turnOnBlockedUntil` to installed for the account/mapping rules below, on the real definition, restored after. */
async function withStepsInstalled<T>(fn: () => Promise<T>): Promise<T> {
  const def = findSwitch('purchase_event_fx_rates_enabled')! as { turnOnBlockedUntil?: { installed: boolean; why: string } }
  const before = def.turnOnBlockedUntil
  def.turnOnBlockedUntil = { installed: true, why: before?.why ?? '' }
  try { return await fn() } finally { def.turnOnBlockedUntil = before }
}

test('purchase_event_fx_rates_enabled: INTERLOCK (LOW-18) released: the switch still defaults off, and turning it on still goes through every other check; with the interlock closed it is refused (MUTATION: drop the check or flip the constant => red)', async () => {
  const { PURCHASE_EVENT_FX_STEPS_COMPLETE } = await import('../lib/domain/settings/system-switches')
  assert.equal(PURCHASE_EVENT_FX_STEPS_COMPLETE, true, 'the interlock is released; releasing it does not turn the switch on')
  assert.equal(findSwitch('purchase_event_fx_rates_enabled')!.defaultValue, 'false')
  // Released: the other checks still run. Unmapped accounts (Xero sync on) refuse; nothing is written.
  const unmapped = fakeDb({ xero_sync_enabled: 'true' })
  const refused = await run('set', FX_ON, unmapped)
  assert.equal(refused.code, 3, refused.out)
  assert.doesNotMatch(refused.err, /cannot be turned on yet/)
  assert.equal(unmapped.settings.get('purchase_event_fx_rates_enabled'), undefined)
  // The bill-writer check still runs (--env-file is mandatory).
  const mapped = fakeDb({ xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499', xero_purchase_price_variance_account: '510' })
  const noFile = await run('set', FX_ON_NO_FILE, mapped)
  assert.equal(noFile.code, 3, noFile.out)
  assert.match(noFile.err, /--env-file/)
  assert.equal(mapped.settings.get('purchase_event_fx_rates_enabled'), undefined)
  // A stored 'true' re-asserted without the installation env file meets the check too (it reads as on now, so it must not skip it).
  const stored = fakeDb({ purchase_event_fx_rates_enabled: 'true', xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499', xero_purchase_price_variance_account: '510' })
  const storedRun = await run('set', FX_ON_NO_FILE, stored)
  assert.equal(storedRun.code, 3, storedRun.out)
  assert.match(storedRun.err, /without --env-file/, 'the bill-writer check is the one that refused')
  assert.match(storedRun.err, /CURRENTLY ON and in effect/, 'says the switch is still on')
  assert.match(storedRun.err, /--value false/, 'names how to turn it off')
  assert.equal(stored.settings.get('purchase_event_fx_rates_enabled')?.value, 'true', 'the stored value is unchanged')
  assert.equal(stored.audits.length, 0, 'a refusal writes no audit row')
  // A passing re-assertion over a stored true changes nothing but records an audit entry.
  const passing = fakeDb({ purchase_event_fx_rates_enabled: 'true', xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499', xero_purchase_price_variance_account: '510' })
  const dry = await run('set', FX_ON.filter((a) => a !== '--yes'), passing)
  assert.equal(dry.code, 0, dry.err)
  assert.match(dry.out, /audit entry of the re-assertion/)
  assert.equal(passing.audits.length, 0, 'a dry run writes nothing')
  const again = await run('set', FX_ON, passing)
  assert.equal(again.code, 0, again.err)
  assert.match(again.out, /audit entry of this re-assertion was written/)
  assert.equal(passing.settings.get('purchase_event_fx_rates_enabled')?.value, 'true')
  assert.equal(passing.audits.length, 1, 'one audit row for the re-assertion')
  assert.equal((passing.audits[0]!.data.metadata as Record<string, unknown>).reassertion, true)
  // settings:get warns when the switch is ON with no audit entry that set it true.
  const unaudited = fakeDb({ purchase_event_fx_rates_enabled: 'true' })
  const got = await run('get', ['--key', 'purchase_event_fx_rates_enabled'], unaudited)
  assert.match(got.out, /WARNING: .*no settings:set audit entry/)
  const audited = await run('get', ['--key', 'purchase_event_fx_rates_enabled'], passing)
  assert.doesNotMatch(audited.out, /WARNING/)
  // The readiness check's reader says the same.
  const { purchaseEventFxOnWithoutAudit } = await import('../lib/domain/purchasing/purchase-event-fx-settings')
  assert.equal(await purchaseEventFxOnWithoutAudit(unaudited.db as never), true)
  assert.equal(await purchaseEventFxOnWithoutAudit(passing.db as never), false)
  assert.equal(await purchaseEventFxOnWithoutAudit(fakeDb().db as never), false, 'off: nothing to warn about')
  // Fully satisfied: it goes through, and turning it off is never refused.
  assert.equal((await run('set', FX_ON, mapped)).code, 0)
  assert.equal(mapped.settings.get('purchase_event_fx_rates_enabled')?.value, 'true')
  const on = fakeDb({ purchase_event_fx_rates_enabled: 'true' })
  assert.equal((await run('set', ['--key', 'purchase_event_fx_rates_enabled', '--value', 'false', ...SET, '--yes', '--confirm-admin'], on)).code, 0)
  // The mechanism: with the interlock closed (a build before the release) the turn-on is refused however well mapped.
  const def = findSwitch('purchase_event_fx_rates_enabled')! as { turnOnBlockedUntil?: { installed: boolean; why: string } }
  const before = def.turnOnBlockedUntil
  def.turnOnBlockedUntil = { installed: false, why: before?.why ?? '' }
  try {
    const closed = fakeDb({ xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499', xero_purchase_price_variance_account: '510' })
    const r = await run('set', FX_ON, closed)
    assert.equal(r.code, 3, r.out)
    assert.match(r.err, /cannot be turned on yet: the last part of step 3 of the per-event purchase FX work/)
    assert.equal(closed.settings.get('purchase_event_fx_rates_enabled'), undefined)
  } finally { def.turnOnBlockedUntil = before }
})

test('purchase_event_fx_rates_enabled: refused on while Xero sync is on and the realised FX or PPV account is unmapped, in the dry run and with --yes; nothing is written (MUTATION: drop the check => red)', () => withStepsInstalled(async () => {
  for (const [name, rows, missing] of [
    ['both unmapped', { xero_sync_enabled: 'true' }, /Realised FX Gain\/Loss.*and Purchase Price Variance/],
    ['PPV unmapped', { xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499' }, /Purchase Price Variance \(xero_purchase_price_variance_account\) is not mapped/],
    ['realised FX blank', { xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '  ', xero_purchase_price_variance_account: '510' }, /Realised FX Gain\/Loss \(xero_realised_fx_gain_loss_account\) is not mapped/],
  ] as const) {
    for (const argv of [FX_ON.slice(0, -2), FX_ON]) {
      const f = fakeDb({ ...rows })
      const r = await run('set', argv, f)
      assert.equal(r.code, 3, `${name}: ${r.out}`)
      assert.match(r.err, missing, name)
      assert.equal(f.settings.get('purchase_event_fx_rates_enabled'), undefined, name)
      assert.equal(f.audits.length, 0, name)
    }
  }
}))

test('purchase_event_fx_rates_enabled: turns on when both accounts are mapped, or when Xero sync is off; turning it off is never refused', () => withStepsInstalled(async () => {
  const mapped = fakeDb({ xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499', xero_purchase_price_variance_account: '510' })
  const on = await run('set', FX_ON, mapped)
  assert.equal(on.code, 0, on.err)
  assert.equal(mapped.settings.get('purchase_event_fx_rates_enabled')!.value, 'true')
  const syncOff = fakeDb({ xero_sync_enabled: 'false' })
  assert.equal((await run('set', FX_ON, syncOff)).code, 0)
  const unmappedButOn = fakeDb({ xero_sync_enabled: 'true', purchase_event_fx_rates_enabled: 'true' })
  const off = await run('set', ['--key', 'purchase_event_fx_rates_enabled', '--value', 'false', ...SET, '--yes', '--confirm-admin'], unmappedButOn)
  assert.equal(off.code, 0, off.err)
  assert.equal(unmappedButOn.settings.get('purchase_event_fx_rates_enabled')!.value, 'false')
}))

test('purchase_event_fx_rates_enabled: the write transaction re-checks the accounts (an unmapping committed after the dry run still refuses)', () => withStepsInstalled(async () => {
  const { writeSwitch } = await import('../lib/domain/settings/system-switches')
  const f = fakeDb({ xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499' })
  const result = await writeSwitch(f.db as never, { def: findSwitch('purchase_event_fx_rates_enabled')!, value: 'true', by: 'jan', reason: 'test', adminConfirmed: true })
  assert.equal(result.ok, false)
  assert.equal(f.settings.get('purchase_event_fx_rates_enabled'), undefined)
}))

// unpaid-invoice deferral: unpaid invoiced revenue deferral. Off by default, ADMIN, stamps its switch-on instant, and its keys are the ones the daily batch reads.
test('xero_defer_unpaid_invoiced_revenue_enabled: off by default, ADMIN, stamped on and cleared off; keys equal the reader\'s', async () => {
  const def = findSwitch('xero_defer_unpaid_invoiced_revenue_enabled')!
  assert.equal(def.defaultValue, 'false')
  assert.equal(def.adminOnly, true)
  const reader = await import('../lib/domain/accounting/invoice-basis-deferral')
  const sw = await import('../lib/domain/settings/system-switches')
  assert.equal(sw.INVOICE_BASIS_DEFERRAL_SWITCH_KEY, reader.INVOICE_BASIS_DEFERRAL_SWITCH_KEY)
  assert.equal(sw.INVOICE_BASIS_DEFERRAL_ENABLED_AT_KEY, reader.INVOICE_BASIS_DEFERRAL_ENABLED_AT_KEY)
  assert.equal(def.stampOnKey, reader.INVOICE_BASIS_DEFERRAL_ENABLED_AT_KEY)
  const refused = await run('set', ['--key', def.key, '--value', 'true', ...SET, '--yes'])
  assert.equal(refused.code, 3)
  const on = await run('set', ['--key', def.key, '--value', 'true', ...SET, '--yes', '--confirm-admin'])
  assert.equal(on.code, 0, on.err)
  const stamp = on.f.settings.get(def.stampOnKey!)?.value
  assert.ok(stamp && !Number.isNaN(new Date(stamp).getTime()), 'switch-on instant stamped')
  const off = await run('set', ['--key', def.key, '--value', 'false', ...SET, '--yes', '--confirm-admin'], on.f)
  assert.equal(off.code, 0, off.err)
  assert.equal(off.f.settings.has(def.stampOnKey!), false)
})

test('refund_delete_enabled: registered as an ADMIN switch, off by default, key equal to the reader\'s, no turn-on prerequisite, and turning it off is never refused', async () => {
  const def = findSwitch('refund_delete_enabled')!
  assert.ok(def)
  assert.equal(def.key, REFUND_DELETE_SETTING)
  assert.equal(def.adminOnly, true)
  assert.equal(def.defaultValue, 'false')
  assert.equal(def.requires, undefined)
  assert.equal(validateSwitchValue(def, 'TRUE').ok, false)
  assert.equal(refundDeleteEnabledFromSetting('true'), true)
  assert.equal(refundDeleteEnabledFromSetting('TRUE'), false)
  const args = ['--key', 'refund_delete_enabled', '--value', 'true', ...SET, '--yes']
  const noAdmin = await run('set', args, fakeDb())
  assert.equal(noAdmin.code, 3)
  assert.equal(noAdmin.f.settings.get('refund_delete_enabled'), undefined)
  const on = await run('set', [...args, '--confirm-admin'], fakeDb())
  assert.equal(on.code, 0)
  assert.equal(on.f.settings.get('refund_delete_enabled')!.value, 'true')
  const dry = await run('set', ['--key', 'refund_delete_enabled', '--value', 'true', ...SET, '--confirm-admin'], fakeDb())
  assert.equal(dry.f.settings.get('refund_delete_enabled'), undefined)
  const off = await run('set', ['--key', 'refund_delete_enabled', '--value', 'false', ...SET, '--yes'], fakeDb({ refund_delete_enabled: 'true', xero_sync_enabled: 'true' }))
  assert.equal(off.code, 3)
  const offAdmin = await run('set', ['--key', 'refund_delete_enabled', '--value', 'false', ...SET, '--yes', '--confirm-admin'], fakeDb({ refund_delete_enabled: 'true' }))
  assert.equal(offAdmin.code, 0)
  assert.equal(offAdmin.f.settings.get('refund_delete_enabled')!.value, 'false')
})

test('refund_returns_in_transit_enabled: an ADMIN switch, off by default, key equal to the reader\'s, refused on while Xero sync is on and the Stock in Transit or Inventory account is unmapped, and turning it off is never refused', async () => {
  const def = findSwitch('refund_returns_in_transit_enabled')!
  assert.ok(def)
  assert.equal(def.key, REFUND_RETURNS_IN_TRANSIT_SETTING)
  assert.equal(def.adminOnly, true)
  assert.equal(def.defaultValue, 'false')
  assert.equal(validateSwitchValue(def, 'TRUE').ok, false)
  const on = ['--key', 'refund_returns_in_transit_enabled', '--value', 'true', ...SET, '--yes', '--confirm-admin']
  for (const [name, rows, missing] of [
    ['both unmapped', { xero_sync_enabled: 'true' }, /Stock in Transit.*and Inventory/],
    ['transit blank', { xero_sync_enabled: 'true', xero_transit_account: '  ', xero_inventory_account: '630' }, /Stock in Transit \(xero_transit_account\) is not mapped/],
    ['inventory unmapped', { xero_sync_enabled: 'true', xero_transit_account: '631' }, /Inventory \(xero_inventory_account\) is not mapped/],
  ] as const) {
    const f = fakeDb({ ...rows })
    const r = await run('set', on, f)
    assert.equal(r.code, 3, `${name}: ${r.out}`)
    assert.match(r.err, missing, name)
    assert.equal(f.settings.get('refund_returns_in_transit_enabled'), undefined, name)
    assert.equal(f.audits.length, 0, name)
  }
  const noAdmin = await run('set', on.slice(0, -1), fakeDb({ xero_sync_enabled: 'false' }))
  assert.equal(noAdmin.f.settings.get('refund_returns_in_transit_enabled'), undefined)
  const mapped = await run('set', on, fakeDb({ xero_sync_enabled: 'true', xero_transit_account: '631', xero_inventory_account: '630' }))
  assert.equal(mapped.code, 0, mapped.err)
  assert.equal(mapped.f.settings.get('refund_returns_in_transit_enabled')!.value, 'true')
  const syncOff = await run('set', on, fakeDb({ xero_sync_enabled: 'false' }))
  assert.equal(syncOff.code, 0, 'with Xero sync off nothing posts, so no account is needed')
  const off = await run('set', ['--key', 'refund_returns_in_transit_enabled', '--value', 'false', ...SET, '--yes', '--confirm-admin'], fakeDb({ refund_returns_in_transit_enabled: 'true', xero_sync_enabled: 'true' }))
  assert.equal(off.code, 0, off.err)
})

test('purchase_event_fx_rates_enabled: BILL-WRITER interlock - --env-file is mandatory and must set the hold variable; refused while the installation file says the hold shadows supplier bills; the shell is not consulted (MUTATION: drop the check => red)', () => withStepsInstalled(async () => {
  const mapped = () => fakeDb({ xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499', xero_purchase_price_variance_account: '510' })
  const before = process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = ''
  try {
    const noFile = await run('set', FX_ON_NO_FILE, mapped())
    assert.equal(noFile.code, 3, 'no --env-file: refused, whatever this shell says')
    assert.match(noFile.err, /without --env-file/)
  } finally {
    if (before === undefined) delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
    else process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = before
  }
  const dir = mkdtempSync(join(tmpdir(), 'pfx-env-'))
  try {
    const file = join(dir, 'ims.env')
    const on = (): string[] => ['--key', 'purchase_event_fx_rates_enabled', '--value', 'true', ...SET, '--env-file', file, '--yes', '--confirm-admin']
    writeFileSync(file, 'XERO_WRITES_LIVE_FROM=2026-12-12T09:00:00Z\n')
    chmodSync(file, 0o600)
    const missing = await run('set', on(), mapped())
    assert.equal(missing.code, 3)
    assert.match(missing.err, /does not set PRODUCER_HOLD_ENFORCED_DESTINATIONS/)
    writeFileSync(file, 'PRODUCER_HOLD_ENFORCED_DESTINATIONS=xero\n')
    const shadowed = await run('set', on(), mapped())
    assert.equal(shadowed.code, 3)
    assert.match(shadowed.err, /shadows supplier bills/)
    writeFileSync(file, 'PRODUCER_HOLD_ENFORCED_DESTINATIONS=\n')
    const fileOff = mapped()
    assert.equal((await run('set', on(), fileOff)).code, 0, 'not enforced in the installation file: IMS writes the bills')
    assert.equal(fileOff.settings.get('purchase_event_fx_rates_enabled')!.value, 'true')
    chmodSync(file, 0o644)
    const loose = await run('set', on(), mapped())
    assert.equal(loose.code, 3)
    assert.match(loose.err, /--env-file: .*mode 600/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}))

// The condition check on returns: turning it ON is refused while a quarantine warehouse still looks sellable, in the dry run and again inside
// the write transaction (a warehouse that turns dirty between the two is still refused).
test('return_condition_check_enabled: the quarantine interlock refuses in the dry run and inside the write; turning off never asks', async () => {
  const def = findSwitch('return_condition_check_enabled')!
  assert.equal(def.adminOnly, true)
  assert.equal(def.turnOnInterlock, 'quarantine-warehouses')
  const state = { dirtyOutside: true, dirtyInside: true }
  const delegates = (dirty: () => boolean) => {
    const zero = { count: async () => 0 }
    return {
      warehouse: { findMany: async () => [{ id: 'w1', code: 'QAR', name: 'Quarantine', availableForSale: dirty(), syncToStore: false, isDefault: false, defaultReturnWarehouse: false, availableForPurchaseOrders: false }] },
      externalWmsBinding: zero, orderAllocation: { findMany: async () => [] }, shipmentLine: { findMany: async () => [] }, shipment: zero, productionOrder: zero, stockTransfer: zero, purchaseOrder: zero,
    }
  }
  const withInterlock = (f: ReturnType<typeof fakeDb>) => {
    Object.assign(f.db, delegates(() => state.dirtyOutside))
    const realTx = f.db.$transaction.bind(f.db)
    ;(f.db as { $transaction: unknown }).$transaction = (fn: (tx: unknown) => Promise<unknown>) => realTx((tx) => fn({ ...tx, ...delegates(() => state.dirtyInside) }))
    return f
  }
  const on = ['--key', def.key, '--value', 'true', ...SET]

  const dry = await run('set', on, withInterlock(fakeDb()))
  assert.equal(dry.code, 3, 'the dry run refuses too')
  assert.match(dry.err, /QAR \(marked Available for sale\)/)

  state.dirtyOutside = false
  const inside = await run('set', [...on, '--yes', '--confirm-admin'], withInterlock(fakeDb()))
  assert.equal(inside.code, 3, 'refused inside the write transaction')
  assert.equal(inside.f.settings.get(def.key), undefined, 'nothing written')

  state.dirtyInside = false
  const ok = await run('set', [...on, '--yes', '--confirm-admin'], withInterlock(fakeDb()))
  assert.equal(ok.code, 0, ok.err)
  assert.equal(ok.f.settings.get(def.key)!.value, 'true')

  state.dirtyOutside = true
  state.dirtyInside = true
  const off = await run('set', ['--key', def.key, '--value', 'false', ...SET, '--yes', '--confirm-admin'], withInterlock(ok.f))
  assert.equal(off.code, 0, `turning it off is never refused (${off.err})`)
})

test('landed_cost_floor_cogs_enabled: an ADMIN switch, off by default, key equal to the reader\'s, refused on while Xero sync is on and COGS or transit is unmapped', async () => {
  const def = findSwitch('landed_cost_floor_cogs_enabled')!
  assert.equal(def.adminOnly, true)
  assert.equal(def.defaultValue, 'false')
  const reader = await import('../lib/domain/purchasing/landed-floor-cogs')
  assert.equal(def.key, reader.LANDED_FLOOR_COGS_SWITCH_KEY)
  assert.deepEqual(def.requiresMappedSettings?.settings.map((s) => s.key), ['xero_cogs_account', 'xero_transit_account', 'xero_sync_cogs_journal'])
  const refused = await run('set', ['--key', def.key, '--value', 'true', ...SET, '--yes', '--confirm-admin'], fakeDb({ xero_sync_enabled: 'true', xero_transit_account: '1300' }))
  assert.equal(refused.code, 3)
  assert.match(refused.err, /COGS/)
  const ok = await run('set', ['--key', def.key, '--value', 'true', ...SET, '--yes', '--confirm-admin'], fakeDb({ xero_sync_enabled: 'true', xero_transit_account: '1300', xero_cogs_account: '5000', xero_sync_cogs_journal: 'submitted' }))
  assert.equal(ok.code, 0, ok.err)
})

test('stock_adjustment_reason_cost_required: an ADMIN switch, off by default, key equal to the reader\'s, refused on only while the journal would post and the inventory account is unmapped, and while no suitable reason exists (dry run and inside the write)', async () => {
  const def = findSwitch('stock_adjustment_reason_cost_required')!
  assert.ok(def)
  assert.equal(def.adminOnly, true)
  assert.equal(def.defaultValue, 'false')
  assert.equal(def.turnOnInterlock, 'stock-adjustment-reasons')
  const policy = await import('../lib/domain/inventory/stock-adjustment-policy')
  assert.equal(def.key, policy.STOCK_ADJUSTMENT_REASON_COST_REQUIRED_KEY)
  assert.equal(validateSwitchValue(def, 'TRUE').ok, false, 'the reader is === \'true\'')
  assert.equal(def.requiresMappedSettings, undefined, 'the account prerequisite is the interlock\'s, judged by the posting verdict, not by the sync switch alone')
  const state = { reasons: [{ name: 'Damaged', accountCode: '7000' }] as Array<{ name: string; accountCode: string | null }>, reasonsInside: [{ name: 'Damaged', accountCode: '7000' }] as Array<{ name: string; accountCode: string | null }> }
  const withReasons = (f: ReturnType<typeof fakeDb>) => {
    Object.assign(f.db, { adjustmentReason: { findMany: async () => state.reasons } })
    const realTx = f.db.$transaction.bind(f.db)
    ;(f.db as { $transaction: unknown }).$transaction = (fn: (tx: unknown) => Promise<unknown>) => realTx((tx) => fn({ ...tx, adjustmentReason: { findMany: async () => state.reasonsInside } }))
    return f
  }
  const posting = (over: Partial<{ connectorPresent: boolean; inventoryAccount: string | null; verdict: string | null }> = {}) => ({ postingState: async () => ({ connectorPresent: true, inventoryAccount: '630', verdict: 'post', ...over }) })
  const on = ['--key', def.key, '--value', 'true', ...SET, '--yes', '--confirm-admin']

  const unmapped = withReasons(fakeDb())
  const r1 = await run('set', on, unmapped, undefined, posting({ inventoryAccount: '' }))
  assert.equal(r1.code, 3)
  assert.match(r1.err, /no inventory account is mapped/)
  assert.equal(r1.f.settings.get(def.key), undefined)
  assert.equal(r1.f.audits.length, 0)

  // LOW-1: the prerequisite is the write path's own condition. Verdict not post (inventory-adjustment sync type off, Xero not active) or no connector: nothing is ever refused, so nothing is required.
  for (const over of [{ verdict: 'not-configured', inventoryAccount: '' }, { verdict: 'no-chart', inventoryAccount: '' }, { connectorPresent: false, verdict: null, inventoryAccount: '' }]) {
    const open = await run('set', on, withReasons(fakeDb({ xero_sync_enabled: 'true' })), undefined, posting(over))
    assert.equal(open.code, 0, `${JSON.stringify(over)}: ${open.err}`)
  }
  // chart-retired is refused like post (the write path refuses it too).
  const retired = await run('set', on, withReasons(fakeDb()), undefined, posting({ verdict: 'chart-retired', inventoryAccount: '' }))
  assert.equal(retired.code, 3)
  // Whitespace-only: the inventory account is trimmed when read (blank); a reason's code is mapped when non-empty, exactly as the write path tests it.
  state.reasons = [{ name: 'Free text', accountCode: ' ' }]
  const wsReason = await run('set', on, withReasons(fakeDb()), undefined, posting())
  assert.equal(wsReason.code, 0, 'a reason code the write path treats as mapped is accepted here too')

  state.reasons = []
  const none = await run('set', on, withReasons(fakeDb()), undefined, posting({ verdict: null, connectorPresent: false }))
  assert.equal(none.code, 3, 'no active reason: refused even when nothing would post')
  assert.match(none.err, /no active adjustment reason exists/)

  state.reasons = [{ name: 'Free text', accountCode: null }]
  const noAccount = await run('set', on, withReasons(fakeDb()), undefined, posting())
  assert.equal(noAccount.code, 3)
  assert.match(noAccount.err, /no active adjustment reason has an account/)
  const nothingPosts = await run('set', on, withReasons(fakeDb()), undefined, posting({ verdict: 'not-configured' }))
  assert.equal(nothingPosts.code, 0, `when the journal would not post no account is needed, only an active reason (${nothingPosts.err})`)

  // The write transaction re-checks: a reason removed after the dry run still refuses.
  state.reasons = [{ name: 'Damaged', accountCode: '7000' }]
  state.reasonsInside = []
  const inside = await run('set', on, withReasons(fakeDb()), undefined, posting())
  assert.equal(inside.code, 3, 'refused inside the write transaction')
  assert.match(inside.err, /no active adjustment reason exists/, 'with the interlock\'s own message')
  assert.equal(inside.f.settings.get(def.key), undefined)

  state.reasonsInside = [{ name: 'Damaged', accountCode: '7000' }]
  const ok = await run('set', on, withReasons(fakeDb()), undefined, posting())
  assert.equal(ok.code, 0, ok.err)
  assert.equal(ok.f.settings.get(def.key)!.value, 'true')

  // Turning off, and a value already stored as 'true', are never refused (an installation that set it by SQL keeps working).
  state.reasons = []; state.reasonsInside = []
  const off = await run('set', ['--key', def.key, '--value', 'false', ...SET, '--yes', '--confirm-admin'], withReasons(fakeDb({ [def.key]: 'true' })), undefined, posting())
  assert.equal(off.code, 0, off.err)
  const unchanged = await run('set', on, withReasons(fakeDb({ [def.key]: 'true' })), undefined, posting())
  assert.equal(unchanged.code, 0, 'the reason interlock does not re-run for an already-on switch')
  assert.match(unchanged.out, /already true/)
})

test('stock_adjustment_reason_cost_required dry run: advises on active reasons with no account and on the Stock count reason, without refusing or writing', async () => {
  const key = 'stock_adjustment_reason_cost_required'
  const posting = { postingState: async () => ({ connectorPresent: true, inventoryAccount: '630', verdict: 'post' }) }
  const dry = (reasons: Array<{ id: string; name: string; accountCode: string | null }>) => {
    const f = fakeDb()
    Object.assign(f.db, { adjustmentReason: { findMany: async () => reasons } })
    return run('set', ['--key', key, '--value', 'true', ...SET], f, undefined, posting)
  }
  const none = await dry([{ id: 'a', name: 'Damaged', accountCode: '7000' }])
  assert.equal(none.code, 0, none.err)
  assert.match(none.out, /no single active adjustment reason is called "Stock count"/)
  assert.doesNotMatch(none.out, /have no account|has no account/)
  assert.match(none.out, /Dry run/)
  assert.equal(none.f.settings.get(key), undefined)

  const gaps = await dry([{ id: 'a', name: 'Damaged', accountCode: null }, { id: 'b', name: 'Lost', accountCode: '' }, { id: 'c', name: 'stock count', accountCode: null }, { id: 'd', name: 'Found', accountCode: '7000' }])
  assert.equal(gaps.code, 0, gaps.err)
  assert.match(gaps.out, /3 active adjustment reasons have no account \("Damaged", "Lost", "stock count"\)/)
  assert.match(gaps.out, /"Stock count" reason has no account/)
  assert.doesNotMatch(gaps.out, /no single active adjustment reason is called/)

  const clean = await dry([{ id: 'a', name: 'Damaged', accountCode: '7000' }, { id: 'c', name: 'Stock count', accountCode: '7100' }])
  assert.doesNotMatch(clean.out, /Advisory/)
})

test('stock_adjustment_release_reserved and mintsoft_align_up_requires_receipt_evidence: ADMIN switches, off by default, keys equal to the readers\', no turn-on prerequisite, turning off never refused', async () => {
  const stock = await import('node:fs').then((fs) => fs.readFileSync('app/actions/stock.ts', 'utf8'))
  assert.match(stock, /getSettingValue\('stock_adjustment_release_reserved'\)\) === 'true'/, 'the reader reads exactly true')
  const evidence = await import('../lib/connectors/mintsoft/settings/align-up-receipt-evidence')
  for (const [key, reader] of [['stock_adjustment_release_reserved', 'stock_adjustment_release_reserved'], ['mintsoft_align_up_requires_receipt_evidence', evidence.MINTSOFT_ALIGN_UP_RECEIPT_EVIDENCE_SETTING]] as const) {
    const def = findSwitch(key)!
    assert.ok(def, key)
    assert.equal(def.key, reader)
    assert.equal(def.adminOnly, true)
    assert.equal(def.defaultValue, 'false')
    assert.equal(def.requires, undefined)
    assert.equal(def.requiresMappedSettings, undefined)
    assert.equal(def.turnOnInterlock, undefined)
    assert.equal(validateSwitchValue(def, 'TRUE').ok, false)
    const adminless = await run('set', ['--key', key, '--value', 'true', ...SET, '--yes'], fakeDb())
    assert.equal(adminless.code, 3, `${key}: --yes alone is refused`)
    assert.match(adminless.err, /--confirm-admin/, `${key}: the refusal names the missing flag`)
    assert.equal(adminless.f.settings.get(key), undefined)
    const on = await run('set', ['--key', key, '--value', 'true', ...SET, '--yes', '--confirm-admin'], fakeDb())
    assert.equal(on.code, 0, `${key}: ${on.err}`)
    assert.equal(on.f.settings.get(key)!.value, 'true')
    assert.equal(on.f.audits.length, 1)
    const off = await run('set', ['--key', key, '--value', 'false', ...SET, '--yes', '--confirm-admin'], fakeDb({ [key]: 'true' }))
    assert.equal(off.code, 0, `${key}: ${off.err}`)
  }
})

test('xero_coupon_discount_account_enabled: the refund and credit-note block is OPEN (support installed), but the switch is still refused without the reclass-journals flag', async () => {
  const { COUPON_DISCOUNT_REFUND_SUPPORT_BUILT } = await import('../lib/domain/settings/system-switches')
  assert.equal(COUPON_DISCOUNT_REFUND_SUPPORT_BUILT, true)
  const noReclass = fakeDb({ xero_sync_enabled: 'true', xero_discount_account: '220' })
  const refused = await run('set', ['--key', COUPON_DISCOUNT_SWITCH_KEY, '--value', 'true', ...SET, '--yes', '--confirm-admin'], noReclass)
  assert.equal(refused.code, 3, refused.out)
  assert.match(refused.err, /reclass journals/)
  assert.equal(noReclass.settings.get(COUPON_DISCOUNT_SWITCH_KEY), undefined)
  const ready = fakeDb({ [COUPON_RECLASS_JOURNALS_POSTED_KEY]: 'true', [COUPON_DEMO_CHECKS_PASSED_KEY]: 'true', xero_sync_enabled: 'true', xero_discount_account: '220' })
  const on = await run('set', ['--key', COUPON_DISCOUNT_SWITCH_KEY, '--value', 'true', ...SET, '--yes', '--confirm-admin'], ready)
  assert.equal(on.code, 0, on.err)
})

test('xero_coupon_discount_account_enabled: an ADMIN switch, off by default, refused on until the reclass journals are recorded as posted and (Xero sync on) the discount account is mapped, stamps its effective date, and turning it off removes the stamp', async () => {
  await couponSwitchRules()
})

async function couponSwitchRules() {
  const def = findSwitch(COUPON_DISCOUNT_SWITCH_KEY)!
  assert.ok(def)
  assert.equal(def.adminOnly, true)
  assert.equal(def.defaultValue, 'false')
  assert.equal(def.stampOnKey, COUPON_DISCOUNT_ENABLED_AT_KEY)
  assert.equal(validateSwitchValue(def, 'TRUE').ok, false)
  assert.equal(findSwitch(COUPON_RECLASS_JOURNALS_POSTED_KEY)?.adminOnly, true)
  const on = ['--key', COUPON_DISCOUNT_SWITCH_KEY, '--value', 'true', ...SET, '--yes', '--confirm-admin']
  // The refusal hook: the reclass journals are not recorded as posted.
  const noReclass = fakeDb({ xero_sync_enabled: 'false' })
  const refused = await run('set', on, noReclass)
  assert.equal(refused.code, 3, refused.out)
  assert.match(refused.err, new RegExp(COUPON_RECLASS_JOURNALS_POSTED_KEY))
  assert.equal(noReclass.settings.get(COUPON_DISCOUNT_SWITCH_KEY), undefined)
  // Reclass journals recorded but the demo-organisation checks not: refused, naming the flag.
  const noDemo = fakeDb({ [COUPON_RECLASS_JOURNALS_POSTED_KEY]: 'true', xero_sync_enabled: 'true', xero_discount_account: '220' })
  const refusedDemo = await run('set', on, noDemo)
  assert.equal(refusedDemo.code, 3)
  assert.match(refusedDemo.err, new RegExp(COUPON_DEMO_CHECKS_PASSED_KEY))
  assert.equal(findSwitch(COUPON_DEMO_CHECKS_PASSED_KEY)?.adminOnly, true)
  assert.equal(findSwitch(COUPON_DEMO_CHECKS_PASSED_KEY)?.defaultValue, 'false')
  // Recorded as posted, Xero sync on, discount account unmapped.
  const unmapped = fakeDb({ [COUPON_RECLASS_JOURNALS_POSTED_KEY]: 'true', [COUPON_DEMO_CHECKS_PASSED_KEY]: 'true', xero_sync_enabled: 'true' })
  const refusedUnmapped = await run('set', on, unmapped)
  assert.equal(refusedUnmapped.code, 3)
  assert.match(refusedUnmapped.err, /Discounts Given \(xero_discount_account\) is not mapped/)
  // All satisfied: on, stamped.
  const ok = fakeDb({ [COUPON_RECLASS_JOURNALS_POSTED_KEY]: 'true', [COUPON_DEMO_CHECKS_PASSED_KEY]: 'true', xero_sync_enabled: 'true', xero_discount_account: '220' })
  const done = await run('set', on, ok)
  assert.equal(done.code, 0, done.err)
  assert.equal(ok.settings.get(COUPON_DISCOUNT_SWITCH_KEY)!.value, 'true')
  assert.ok(Number.isFinite(Date.parse(ok.settings.get(COUPON_DISCOUNT_ENABLED_AT_KEY)!.value)), 'the effective date is stamped')
  // The prerequisite cannot be withdrawn while the switch is on.
  const withdraw = await run('set', ['--key', COUPON_RECLASS_JOURNALS_POSTED_KEY, '--value', 'false', ...SET, '--yes', '--confirm-admin'], ok)
  assert.equal(withdraw.code, 3)
  const withdrawDemo = await run('set', ['--key', COUPON_DEMO_CHECKS_PASSED_KEY, '--value', 'false', ...SET, '--yes', '--confirm-admin'], ok)
  assert.equal(withdrawDemo.code, 3)
  // Off: allowed, stamp removed.
  const off = await run('set', ['--key', COUPON_DISCOUNT_SWITCH_KEY, '--value', 'false', ...SET, '--yes', '--confirm-admin'], ok)
  assert.equal(off.code, 0, off.err)
  assert.equal(ok.settings.get(COUPON_DISCOUNT_ENABLED_AT_KEY), undefined)
}

const FX_MAPPED = { xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '499', xero_purchase_price_variance_account: '510' }
const FX_GET = ['--key', 'purchase_event_fx_rates_enabled']

test('purchase FX audit row is tied to the stored value: SQL flip to false and back, or any later write, warns until re-asserted (MUTATION: drop the settingVersion compare => red)', async () => {
  const { purchaseEventFxOnWithoutAudit } = await import('../lib/domain/purchasing/purchase-event-fx-settings')
  const f = fakeDb({ ...FX_MAPPED }, { raw: { oid: '16401' } })
  assert.equal((await run('set', FX_ON, f)).code, 0)
  const meta = f.audits[0]!.data.metadata as Record<string, unknown>
  assert.equal(typeof meta.settingVersion, 'string'); assert.equal(meta.installation, 'ims:16401')
  assert.equal(await purchaseEventFxOnWithoutAudit(f.db as never), false, 'verified: no warning')
  assert.doesNotMatch((await run('get', FX_GET, f)).out, /WARNING/)
  // Turned off and on again by SQL: the stored true was never checked, though the newest audit row still says true.
  f.sqlSet('purchase_event_fx_rates_enabled', 'false')
  f.sqlSet('purchase_event_fx_rates_enabled', 'true')
  assert.equal(await purchaseEventFxOnWithoutAudit(f.db as never), true)
  assert.match((await run('get', FX_GET, f)).out, /WARNING: .*no settings:set audit entry verified this stored value/)
  // Re-asserting through the command runs the checks again and ties a new audit row to the current row: warning clears.
  const again = await run('set', FX_ON, f)
  assert.equal(again.code, 0, again.err)
  assert.equal(f.audits.length, 2)
  assert.equal(await purchaseEventFxOnWithoutAudit(f.db as never), false)
  // Re-asserted over the same true by SQL (same value): still a new version, still warns.
  f.sqlSet('purchase_event_fx_rates_enabled', 'true')
  assert.equal(await purchaseEventFxOnWithoutAudit(f.db as never), true)
})

test('purchase FX audit row from another installation (a restore of a stage or demo backup) does not verify this one (MUTATION: drop the installation compare => red)', async () => {
  const { purchaseEventFxOnWithoutAudit } = await import('../lib/domain/purchasing/purchase-event-fx-settings')
  const f = fakeDb({ ...FX_MAPPED }, { raw: { oid: '16401' } })
  assert.equal((await run('set', FX_ON, f)).code, 0)
  assert.equal(await purchaseEventFxOnWithoutAudit(f.db as never), false)
  // The restore brought the setting row AND its audit row (same version, as the restored backup had them), into a database with another oid.
  const row = f.settings.get('purchase_event_fx_rates_enabled')!
  const restored = fakeDb({ ...FX_MAPPED }, { raw: { oid: '99999' } })
  restored.settings.set('purchase_event_fx_rates_enabled', { ...row })
  restored.audits.push(...f.audits)
  assert.equal(await purchaseEventFxOnWithoutAudit(restored.db as never), true, 'audit row names another database')
  // An audit row written before the stamp existed cannot be tied to anything: warns.
  const legacy = fakeDb({ ...FX_MAPPED, purchase_event_fx_rates_enabled: 'true' }, { raw: { oid: '16401' } })
  legacy.audits.push({ data: { metadata: { by: 'jan', newValue: 'true', via: 'settings:set' } } })
  assert.equal(await purchaseEventFxOnWithoutAudit(legacy.db as never), true)
})

test('writeSwitch: the re-assertion audit row needs the command to have run the bill-writer check, and runs the in-transaction check first', async () => {
  const { writeSwitch } = await import('../lib/domain/settings/system-switches')
  const def = findSwitch('purchase_event_fx_rates_enabled')!
  const base = { def, value: 'true', by: 'jan', reason: 'x', adminConfirmed: true }
  // A caller that did not run the check: nothing is recorded (an audit row would say "the turn-on checks passed").
  const unchecked = fakeDb({ ...FX_MAPPED, purchase_event_fx_rates_enabled: 'true' })
  const r1 = await writeSwitch(unchecked.db as never, base)
  assert.deepEqual(r1, { ok: true, changed: false, oldValue: 'true', newValue: 'true' })
  assert.equal(unchecked.audits.length, 0)
  // With the flag it is recorded.
  const checked = fakeDb({ ...FX_MAPPED, purchase_event_fx_rates_enabled: 'true' })
  const r2 = await writeSwitch(checked.db as never, { ...base, turnOnChecksPassed: true })
  assert.equal(r2.ok && r2.audited, true)
  assert.equal(checked.audits.length, 1)
  // The in-transaction check is run on the re-assertion too, and a refusal writes nothing.
  let calls = 0
  const refused = fakeDb({ ...FX_MAPPED, purchase_event_fx_rates_enabled: 'true' })
  const r3 = await writeSwitch(refused.db as never, { ...base, turnOnChecksPassed: true, turnOnTxCheck: async () => { calls += 1; return 'tx check refused' } })
  assert.equal(calls, 1)
  assert.deepEqual(r3, { ok: false, error: 'tx check refused' })
  assert.equal(refused.audits.length, 0)
})

test('with no database URL in the environment it says so, instead of a bare error class, and quotes nothing from the --env-file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-cli-nourl-'))
  const file = join(dir, 'ims.env')
  writeFileSync(file, 'DATABASE_URL=postgresql://u:SECRETVALUE@127.0.0.1:5432/x\n', { mode: 0o600 })
  const saved = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  try {
    for (const [mode, argv] of [
      ['get', ['--key', 'mobile_api_enabled']],
      ['set', ['--key', 'mobile_api_enabled', '--value', 'true', '--by', 'ops', '--reason', 'r', '--env-file', file]],
    ] as const) {
      const errors: string[] = []
      const code = await runSettingsCli({ mode, argv: [...argv], stderr: { error: (line: string) => { errors.push(line) } }, stdout: { log: () => {} } })
      assert.equal(code, 3)
      assert.match(errors.join('\n'), /DATABASE_URL is not set/)
      assert.match(errors.join('\n'), /--env-file does not load/)
      assert.doesNotMatch(errors.join('\n'), /SECRETVALUE/)
    }
  } finally {
    if (saved !== undefined) process.env.DATABASE_URL = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- The JSON-valued settings of the cart engine ---

const JSON_SET = (key: string, value: string, ...flags: string[]) => ['--key', key, '--value', value, ...SET, ...flags]
const WRITE = ['--yes', '--confirm-admin']
// The labels in the other languages are stand-ins.
const METHOD = { id: 'free_shipping:127', labels: { en: 'Free shipping', de: 'DE', fr: 'FR', es: 'ES' }, courierKey: null, countries: ['GB'], requires: 'either', minAmount: '30', ignoreDiscounts: true }

test('the two cart settings are registered under the keys their readers use, as ADMIN JSON values', async () => {
  const { CART_CURRENCY_SURCHARGES_KEY, CART_FREE_SHIPPING_METHODS_KEY } = await import('../lib/domain/cart/settings')
  for (const [key, empty] of [[CART_CURRENCY_SURCHARGES_KEY, '{}'], [CART_FREE_SHIPPING_METHODS_KEY, '[]']] as const) {
    const def = findSwitch(key)
    assert.deepEqual([def?.kind, def?.defaultValue, def?.adminOnly], ['json', empty, true], key)
  }
})

test('a JSON value is stored re-serialised from what was parsed, with an audit entry, so no key is stored twice', async () => {
  const r = await run('set', JSON_SET('cart_currency_surcharges', ' { "EUR": "5", "USD":"2", "EUR": "2" } ', ...WRITE))
  assert.equal(r.code, 0, r.err)
  assert.equal(r.f.settings.get('cart_currency_surcharges')!.value, '{"EUR":"2","USD":"2"}')
  assert.equal(r.f.audits.length, 1)
  assert.equal((r.f.audits[0]!.data.metadata as Record<string, unknown>).newValue, '{"EUR":"2","USD":"2"}')

  const methods = await run('set', JSON_SET('cart_free_shipping_methods', JSON.stringify([METHOD], null, 2), ...WRITE))
  assert.equal(methods.code, 0, methods.err)
  assert.equal(methods.f.settings.get('cart_free_shipping_methods')!.value, JSON.stringify([METHOD]))
  assert.equal(methods.f.audits.length, 1)
  assert.equal((methods.f.audits[0]!.data.metadata as Record<string, unknown>).newValue, JSON.stringify([METHOD]))
})

test('a JSON value is written only with --yes and --confirm-admin', async () => {
  const value = '{"EUR":"2"}'
  const dry = await run('set', JSON_SET('cart_currency_surcharges', value))
  assert.equal(dry.code, 0, dry.err)
  assert.match(dry.out, /Dry run/)
  assert.match(dry.out, /has no settings screen/)
  assert.doesNotMatch(dry.out, /in the screen/)
  const methodsDry = await run('set', JSON_SET('cart_free_shipping_methods', JSON.stringify([METHOD])))
  assert.match(methodsDry.out, /has no settings screen/)
  const noAdmin = await run('set', JSON_SET('cart_currency_surcharges', value, '--yes'))
  assert.equal(noAdmin.code, 3)
  assert.match(noAdmin.err, /--confirm-admin/)
  for (const r of [dry, noAdmin]) assert.deepEqual([r.f.transactions, r.f.settings.size, r.f.audits.length], [0, 0, 0])
})

test('an invalid JSON value is refused by the key\'s own parser and nothing is written', async () => {
  const cases: [string, string, string[]][] = [
    ['cart_currency_surcharges', '{"EUR":"2"}', ['', 'nonsense', '{"EUR":2}', '{"GBP":"2"}', '{"eur":"2"}', '{"EUR":"21"}', '{"EUR":"2.005"}', '[]', 'null', '{"__proto__":"2"}']],
    ['cart_free_shipping_methods', JSON.stringify([METHOD]), ['', '{}', '[1]', JSON.stringify([{ ...METHOD, minAmount: null }]), JSON.stringify([{ ...METHOD, labels: { en: 'x' } }]), JSON.stringify([METHOD, METHOD])]],
  ]
  for (const [key, stored, bad] of cases) {
    for (const value of bad) {
      const r = await run('set', JSON_SET(key, value, ...WRITE), fakeDb({ [key]: stored }))
      assert.equal(r.code, 3, `${key} ${value}`)
      assert.ok(r.err.startsWith(`${key} must be `), r.err)
      assert.match(r.err, /Nothing was written/)
      assert.deepEqual([r.f.transactions, r.f.audits.length, r.f.settings.get(key)!.value], [0, 0, stored], value)
    }
  }
})

test('the registry alone never accepts a JSON value: the command must pass the key\'s parser', () => {
  const def = findSwitch('cart_currency_surcharges')!
  assert.equal(validateSwitchValue(def, '{}').ok, false)
  assert.equal(validateSwitchValue(def, '{}', () => false).ok, false)
  assert.deepEqual(validateSwitchValue(def, '{ }', () => true), { ok: true, value: '{}' })
})

test('settings:get shows a JSON value, and says when the stored one cannot be read', async () => {
  const good = await run('get', ['--key', 'cart_currency_surcharges'], fakeDb({ cart_currency_surcharges: '{"EUR":"2"}' }))
  assert.equal(good.code, 0, good.err)
  assert.match(good.out, /stored: {4}\{"EUR":"2"\}\n {2}effective: \{"EUR":"2"\}\n {2}default: {3}\{\}/)
  const unset = await run('get', ['--key', 'cart_free_shipping_methods'])
  assert.match(unset.out, /effective: \[\]/)
  const bad = await run('get', ['--key', 'cart_currency_surcharges'], fakeDb({ cart_currency_surcharges: '{"EUR":2}' }))
  assert.equal(bad.code, 0, bad.err)
  assert.match(bad.out, /effective: none: the stored value is not valid/)
})


// --- The plain cart settings of the providers ---

test('the cart provider settings are ADMIN values, checked as their readers read them, and stored normalised', async () => {
  const good: [string, string, string][] = [
    ['cart_shipping_timeout_ms', '1', '1'], ['cart_shipping_timeout_ms', '60000', '60000'], ['cart_shipping_daily_call_budget', '0', '0'],
    ['cart_duty_timeout_ms', '1000', '1000'], ['cart_duty_timeout_ms', '30000', '30000'], ['cart_duty_daily_call_budget', '25', '25'],
    ['cart_duty_live_alert_calls', '100', '100'], ['cart_duty_ddp_countries', ' ch, us,', 'CH,US'], ['cart_duty_ddp_countries', '', ''],
    ['cart_duty_transport_mode', 'postal', 'postal'], ['cart_duty_preferential_rates', 'false', 'false'], ['cart_duty_include_handling', 'true', 'true'],
  ]
  for (const [key, value, stored] of good) {
    const r = await run('set', ['--key', key, '--value', value, ...SET, '--yes', '--confirm-admin'], fakeDb({ [key]: 'before' }))
    assert.equal(r.code, 0, `${key} ${value}: ${r.err}`)
    assert.equal(r.f.settings.get(key)!.value, stored, key)
    assert.equal(findSwitch(key)!.adminOnly, true, key)
  }
  const bad: [string, string][] = [
    ['cart_shipping_timeout_ms', '0'], ['cart_shipping_timeout_ms', '60001'], ['cart_shipping_daily_call_budget', '-1'], ['cart_shipping_daily_call_budget', '1.5'],
    ['cart_duty_timeout_ms', '999'], ['cart_duty_timeout_ms', '30001'], ['cart_duty_daily_call_budget', 'ten'], ['cart_duty_live_alert_calls', ''],
    ['cart_duty_ddp_countries', 'UK'], ['cart_duty_ddp_countries', 'CH;US'], ['cart_duty_transport_mode', 'air'], ['cart_duty_transport_mode', 'Courier'],
    ['cart_duty_preferential_rates', 'TRUE'], ['cart_duty_include_handling', '1'],
  ]
  for (const [key, value] of bad) {
    const r = await run('set', ['--key', key, '--value', value, ...SET, '--yes', '--confirm-admin'])
    assert.equal(r.code, 3, `${key} ${value}`)
    assert.equal(r.f.settings.size, 0, key)
  }
  const read = await run('get', ['--key', 'cart_duty_include_handling'])
  assert.match(read.out, /default:\s+none/)
  const unreadable = await run('get', ['--key', 'cart_duty_timeout_ms'], fakeDb({ cart_duty_timeout_ms: 'soon' }))
  assert.match(unreadable.out, /effective:\s+none: the stored value is not valid/)
  const dry = await run('set', ['--key', 'cart_duty_daily_call_budget', '--value', '5', ...SET])
  assert.match(dry.out, /has no settings screen/)
})

test('the cart provider setting keys are the ones the readers use', async () => {
  const cart = await import('../lib/domain/cart/settings')
  const calcurates = await import('../lib/connectors/calcurates/rates-client')
  const dutify = await import('../lib/connectors/dutify/landed-cost-client')
  const shipping = await import('../lib/domain/cart/providers/calcurates-shipping')
  const duty = await import('../lib/domain/cart/providers/dutify-duty')
  for (const key of [
    ...Object.values(cart.CART_DUTY_SETTINGS), calcurates.SHIPPING_BUDGET_SETTING, shipping.SHIPPING_TIMEOUT_SETTING, duty.DUTY_TIMEOUT_SETTING,
    dutify.DUTY_BUDGET_SETTING, dutify.DUTY_ALERT_SETTING,
  ]) assert.ok(findSwitch(key), key)
})
