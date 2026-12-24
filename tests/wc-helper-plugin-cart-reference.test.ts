import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

/**
 * THE COMPANION PLUGIN'S 1.6.0 CART REFERENCE ROUTES (both read only), RUN FOR REAL: each PHP function is lifted out of the plugin and
 * executed by the php binary with the few WordPress functions it calls stubbed. Pattern: tests/wc-helper-plugin-incumbents.test.ts.
 */
const PHP = readFileSync('lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php', 'utf8')
const SECRET = 'shared-secret'
const NONCE = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const RULES = '/wp-json/oti/v1/cart-reference/discount-rules'
const ROLES = '/wp-json/oti/v1/cart-reference/customer-roles'

function phpFunction(name: string): string {
  const start = PHP.indexOf(`    function ${name}(`)
  assert.ok(start > 0, `${name} exists`)
  return PHP.slice(start, PHP.indexOf('\n    }\n', start) + 7)
}
const constant = (name: string) => new RegExp(`^const ${name}\\s*= .*;$`, 'm').exec(PHP)![0]
const php = (program: string) => {
  const result = spawnSync('php', ['-d', 'display_errors=1'], { input: `<?php\n${program}`, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return JSON.parse(result.stdout) as Record<string, unknown>
}

const STUBS = `
const OTI_FX_SECRET_OPT = 'secret';
${constant('OTI_CART_REFERENCE_WINDOW')}
function get_option($k, $d = false) { return $k === 'secret' ? '${SECRET}' : $d; }
class WP_Error { public $code; function __construct($code, $message = '', $data = []) { $this->code = $code; } }
class WP_REST_Response { public $data; public $status; function __construct($data, $status = 200) { $this->data = $data; $this->status = $status; } }
class WP_REST_Request { function __construct(private $method, private $route, private $headers = [], private $params = []) {}
  function get_method() { return $this->method; } function get_route() { return $this->route; }
  function get_header($n) { return $this->headers[$n] ?? null; } function get_param($n) { return $this->params[$n] ?? null; } }
`

test('the signature of the roles read binds the ids that are read: a changed ids is refused', () => {
  const ts = now()
  const route = '/oti/v1/cart-reference/customer-roles'
  const signature = sign(ts, 'GET', `${ROLES}?ids=12`)
  assert.equal(verify({ ts, route, ids: '12', signature }).first, 'ok')
  for (const ids of ['1', '12,1', '13', '', undefined]) assert.equal(verify({ ts, route, ids, signature }).first, 'oti_cart_bad_sig', String(ids))
  assert.equal(verify({ ts, route, ids: '12', signature: sign(ts, 'GET', ROLES) }).first, 'oti_cart_bad_sig', 'signed without the ids')
})

test('the plugin is 1.6.0, in the header and in what the probe reports, and has no syntax error', () => {
  assert.match(PHP, /^\s*\*\s*Version:\s+1\.6\.0\s*$/m)
  assert.match(PHP, /'plugin_version' => '1\.6\.0'/)
  const lint = spawnSync('php', ['-l', 'lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php'], { encoding: 'utf8' })
  assert.equal(lint.status, 0, lint.stdout + lint.stderr)
})

test('the routes are GET only and use the signed permission callback', () => {
  for (const [route, callback] of [['/cart-reference/discount-rules', 'oti_handle_cart_discount_rules'], ['/cart-reference/customer-roles', 'oti_handle_cart_customer_roles'], ['/cart-reference/fixed-price-products', 'oti_handle_cart_fixed_price_products']]) {
    const registrations = PHP.split('register_rest_route(').slice(1).filter((block) => block.startsWith(`OTI_FX_NAMESPACE, '${route}'`))
    assert.equal(registrations.length, 1, route)
    const block = registrations[0]!.slice(0, registrations[0]!.indexOf(']);'))
    assert.match(block, /'methods'\s*=> 'GET',/)
    assert.match(block, /'permission_callback' => 'oti_verify_cart_reference_signature',/)
    assert.ok(block.includes(`'${callback}'`))
  }
})

const sign = (ts: number, method: string, path: string, nonce = NONCE) => createHmac('sha256', SECRET).update(`${ts}\n${method}\n${path}\n${nonce}`).digest('hex')
const now = () => Math.floor(Date.now() / 1000)

function verify(input: { method?: string; route?: string; ts: number; signature: string; ids?: string }) {
  return php(`${STUBS}
function oti_claim_nonce($scope, $nonce, $window) { if (isset($GLOBALS['used'][$scope . $nonce])) { return false; } $GLOBALS['used'][$scope . $nonce] = true; return true; }
${phpFunction('oti_verify_cart_reference_signature')}
$r = new WP_REST_Request(${JSON.stringify(input.method ?? 'GET')}, ${JSON.stringify(input.route ?? '/oti/v1/cart-reference/discount-rules')}, ['x-oti-signature' => ${JSON.stringify(input.signature)}, 'x-oti-timestamp' => ${JSON.stringify(String(input.ts))}, 'x-oti-nonce' => ${JSON.stringify(NONCE)}], ${input.ids === undefined ? '[]' : `['ids' => ${JSON.stringify(input.ids)}]`});
$a = oti_verify_cart_reference_signature($r);
$b = oti_verify_cart_reference_signature($r);
echo json_encode(['first' => $a === true ? 'ok' : $a->code, 'second' => $b === true ? 'ok' : $b->code]);`)
}

test('the signature binds method, path, timestamp and a single-use nonce inside 60 seconds', () => {
  const ts = now()
  assert.deepEqual(verify({ ts, signature: sign(ts, 'GET', RULES) }), { first: 'ok', second: 'oti_cart_replayed' })
  assert.equal(verify({ ts, route: '/oti/v1/cart-reference/customer-roles', ids: '12,13', signature: sign(ts, 'GET', `${ROLES}?ids=12,13`) }).first, 'ok')
  assert.equal(verify({ ts, route: '/oti/v1/cart-reference/customer-roles', signature: sign(ts, 'GET', RULES) }).first, 'oti_cart_bad_sig', 'signed for the other route')
  assert.equal(verify({ ts, method: 'POST', signature: sign(ts, 'GET', RULES) }).first, 'oti_cart_bad_sig')
  assert.equal(verify({ ts: ts - 61, signature: sign(ts - 61, 'GET', RULES) }).first, 'oti_cart_stale')
  assert.equal(verify({ ts, signature: '' }).first, 'oti_cart_missing_sig')
})

function rules(setup: string) {
  return php(`${STUBS}
class FakeWpdb { public $prefix = 'wp_'; public $last_error = ''; public $queries = [];
  function get_results($q, $output = null) { $this->queries[] = $q; ${setup} } }
$wpdb = new FakeWpdb();
if (!defined('ARRAY_A')) { define('ARRAY_A', 'ARRAY_A'); }
${constant('OTI_CONDITION_TYPES_WITH_OPTIONS')}
${phpFunction('oti_cart_redact_conditions')}
${phpFunction('oti_handle_cart_discount_rules')}
$resp = oti_handle_cart_discount_rules(new WP_REST_Request('GET', '/oti/v1/cart-reference/discount-rules'));
echo json_encode(['code' => $resp instanceof WP_Error ? $resp->code : $resp->status, 'data' => $resp instanceof WP_Error ? null : $resp->data, 'queries' => $wpdb->queries]);`)
}

test('the rules handler selects only enabled, non-deleted rows and returns no title, no description and no usage data', () => {
  const out = rules(`return [['id' => '3', 'priority' => '1']];`) as { code: number; data: { ok: boolean; rules: unknown[] }; queries: string[] }
  assert.equal(out.code, 200)
  assert.deepEqual(out.data, { ok: true, rules: [{ id: '3', priority: '1' }] })
  assert.equal(out.queries.length, 1)
  const [, select, rest] = /^SELECT (.*?) FROM wp_wdr_rules (.*)$/.exec(out.queries[0]!)!
  assert.match(rest!, /^WHERE enabled = 1 AND deleted = 0 ORDER BY priority ASC, id ASC$/)
  // used_limits is compared, never returned: the only computed column is the yes/no
  const columns = select!.replace(/CASE WHEN .*? END AS /, '').split(',').map((c) => c.trim())
  assert.deepEqual(columns, ['id', 'enabled', 'deleted', 'exclusive', 'priority', 'apply_to', 'filters', 'conditions', 'product_adjustments', 'cart_adjustments', 'buy_x_get_x_adjustments', 'buy_x_get_y_adjustments', 'bulk_adjustments', 'set_adjustments', 'other_discounts', 'date_from', 'date_to', 'usage_limits', 'rule_language', 'additional', 'max_discount_sum', 'discount_type', 'modified_on', 'usage_limit_reached'])
})

test('a rules table that cannot be read is an error, never an empty rule list', () => {
  assert.equal(rules(`$this->last_error = 'no such table'; return [];`).code, 'oti_cart_rules_unreadable')
  assert.equal(rules(`return null;`).code, 'oti_cart_rules_unreadable')
})

function roles(ids: unknown) {
  return php(`${STUBS}
function get_userdata($id) { if ($id === 999) { return false; } return (object) ['ID' => $id, 'user_login' => 'login' . $id, 'user_email' => 'a@example.test', 'display_name' => 'Some Name', 'roles' => [1 => 'customer', 4 => 'wholesale']]; }
${phpFunction('oti_handle_cart_customer_roles')}
$resp = oti_handle_cart_customer_roles(new WP_REST_Request('GET', '/oti/v1/cart-reference/customer-roles', [], ${ids === null ? '[]' : `['ids' => ${JSON.stringify(ids)}]`}));
echo json_encode(['code' => $resp instanceof WP_Error ? $resp->code : $resp->status, 'data' => $resp instanceof WP_Error ? null : $resp->data]);`)
}

test('the roles handler accepts at most 100 numeric ids and returns role slugs only', () => {
  assert.deepEqual(roles('12,999'), { code: 200, data: { ok: true, roles: { 12: ['customer', 'wholesale'] } } })
  assert.deepEqual(roles('999'), { code: 200, data: { ok: true, roles: {} } })
  assert.equal(roles(Array.from({ length: 100 }, (_, i) => i + 1).join(',')).code, 200)
  for (const bad of [Array.from({ length: 101 }, (_, i) => i + 1).join(','), '', '1,', 'abc', '1,2;3', '1\n', '-1', '1'.repeat(701), null]) {
    assert.equal(roles(bad).code, 'oti_cart_bad_ids', String(bad).slice(0, 20))
  }
})

test('no handler writes anything', () => {
  const body = phpFunction('oti_handle_cart_discount_rules') + phpFunction('oti_handle_cart_customer_roles') + phpFunction('oti_handle_cart_fixed_price_products') + phpFunction('oti_cart_priced_currencies')
  for (const forbidden of ['update_option', 'add_option', 'delete_option', 'update_meta', 'update_user', '->insert(', '->update(', '->delete(', '->query(', '->save(']) {
    assert.ok(!body.includes(forbidden), forbidden)
  }
})

const SIGNED_READS = ['/oti/v1/aelia-rates', '/oti/v1/incumbents', '/oti/v1/cart-reference/discount-rules', '/oti/v1/cart-reference/customer-roles', '/oti/v1/cart-reference/fixed-price-products']

function postDispatch(route: string, status: number) {
  return php(`${STUBS}
${constant('OTI_SIGNED_READ_ROUTES')}
$GLOBALS['actions'] = [];
function do_action($name, $arg = null) { $GLOBALS['actions'][] = [$name, $arg]; }
class FakeResponse { public $headers = []; function __construct(public $status) {} function header($k, $v) { $this->headers[$k] = $v; } }
${phpFunction('oti_never_cache_signed_reads')}
$r = oti_never_cache_signed_reads(new FakeResponse(${status}), null, new WP_REST_Request('GET', ${JSON.stringify(route)}));
echo json_encode(['headers' => (object) $r->headers, 'actions' => $GLOBALS['actions'], 'donotcache' => defined('DONOTCACHEPAGE') && DONOTCACHEPAGE === true]);`)
}

for (const route of SIGNED_READS) {
  test(`no answer of ${route} may be cached, a refusal included`, () => {
    for (const status of [200, 401, 500]) {
      assert.deepEqual(postDispatch(route, status), { headers: { 'Cache-Control': 'no-store, private' }, actions: [['litespeed_control_set_nocache', 'oti signed read']], donotcache: true })
    }
    assert.deepEqual(postDispatch(`${route.toUpperCase()}/`, 200).donotcache, true)
  })
}

test('the no-cache filter is hooked, covers every signed GET route the plugin registers, and leaves other routes alone', () => {
  assert.match(PHP, /^add_filter\('rest_post_dispatch', 'oti_never_cache_signed_reads', 10, 3\);$/m)
  const registered = [...PHP.matchAll(/register_rest_route\(OTI_FX_NAMESPACE, '([^']+)', \[([\s\S]*?)\n    \]\);/g)]
    .filter(([, , body]) => /'methods'\s*=> 'GET'/.test(body!) && !body!.includes('oti_can_download_invoice_pdf'))
    .map(([, path]) => `/oti/v1${path}`)
  for (const route of registered) assert.ok(SIGNED_READS.includes(route), route)
  assert.deepEqual(postDispatch('/wc/v3/products', 200), { headers: {}, actions: [], donotcache: false })
})

type Stored = [post: number, type: string, status: string, parent: number, key: string, value: string | null]
function fixedPrices(rows: unknown[] | null, lastError = '') {
  return php(`${STUBS}
class FakeWpdb { public $posts = 'wp_posts'; public $postmeta = 'wp_postmeta'; public $last_error = ''; public $prepared = null;
  function prepare($q, ...$a) { $this->prepared = [$q, $a]; return $q; }
  function get_results($q, $output = null) { $this->last_error = ${JSON.stringify(lastError)}; return json_decode(${JSON.stringify(JSON.stringify(rows))}, true); } }
$wpdb = new FakeWpdb();
if (!defined('ARRAY_A')) { define('ARRAY_A', 'ARRAY_A'); }
${constant('OTI_FIXED_PRICE_META_KEYS')}
${phpFunction('oti_cart_priced_currencies')}
${phpFunction('oti_handle_cart_fixed_price_products')}
$resp = oti_handle_cart_fixed_price_products(new WP_REST_Request('GET', '/oti/v1/cart-reference/fixed-price-products'));
echo json_encode(['code' => $resp instanceof WP_Error ? $resp->code : $resp->status, 'data' => $resp instanceof WP_Error ? null : $resp->data, 'prepared' => $wpdb->prepared]);`) as { code: number | string; data: { ok: boolean; products: unknown[] } | null; prepared: [string, string[]] }
}
const row = (id: number, value: string | null, type = 'product', parent = 0) => ({ id: String(id), post_type: type, post_parent: String(parent), meta_value: value })

test('fixed prices: one prepared read of the four meta keys over products and variants, without trash and auto-draft', () => {
  const [query, args] = fixedPrices([]).prepared
  assert.deepEqual(args, ['_regular_currency_prices', '_sale_currency_prices', 'variable_regular_currency_prices', 'variable_sale_currency_prices'])
  // the query is run on a small database, so the filter itself is observed
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE wp_posts (ID INTEGER, post_type TEXT, post_status TEXT, post_parent INTEGER); CREATE TABLE wp_postmeta (meta_id INTEGER, post_id INTEGER, meta_key TEXT, meta_value TEXT)')
  const stored: Stored[] = [
    [1, 'product', 'publish', 0, '_regular_currency_prices', 'a'], [2, 'product', 'draft', 0, '_sale_currency_prices', 'b'], [3, 'product_variation', 'private', 2, 'variable_regular_currency_prices', 'c'],
    [4, 'product_variation', 'publish', 2, 'variable_sale_currency_prices', 'd'], [5, 'product', 'trash', 0, '_regular_currency_prices', 'x'], [6, 'product', 'auto-draft', 0, '_regular_currency_prices', 'x'],
    [7, 'shop_coupon', 'publish', 0, '_regular_currency_prices', 'x'], [8, 'product', 'publish', 0, '_price', 'x'],
  ]
  for (const [index, [id, type, status, parent, key, value]] of stored.entries()) {
    db.prepare('INSERT INTO wp_posts VALUES (?, ?, ?, ?)').run(id, type, status, parent)
    db.prepare('INSERT INTO wp_postmeta VALUES (?, ?, ?, ?)').run(index, id, key, value)
  }
  const found = db.prepare(query.replace(/%s/g, '?')).all(...args) as { id: number }[]
  assert.deepEqual(found.map((r) => Number(r.id)), [1, 2, 3, 4])
})

test('fixed prices: id, parent id and currency where a price is non-empty, from JSON or a serialised array, and no price', () => {
  const out = fixedPrices([
    row(10, '{"EUR":"12.50","USD":"","GBP":"9","NOK":null}'), row(10, '{"EUR":"11"}'), row(11, '[]'), row(12, ''), row(13, null), row(14, '{}'),
    row(21, 'a:2:{s:3:"USD";s:1:"5";s:3:"EUR";s:0:"";}', 'product_variation', 12), row(22, '{"NOK":0}', 'product_variation', 12), row(23, 's:12:"{"SEK":"40"}";', 'product'),
  ])
  assert.equal(out.code, 200)
  assert.deepEqual(out.data, { ok: true, products: [
    { id: '10', parent_id: null, currency: 'EUR' }, { id: '21', parent_id: '12', currency: 'USD' }, { id: '22', parent_id: '12', currency: 'NOK' }, { id: '23', parent_id: null, currency: 'SEK' },
  ] })
  assert.deepEqual(fixedPrices([]).data, { ok: true, products: [] })
})

test('fixed prices: a value that cannot be decoded fails the read, and an object is never unserialised', () => {
  for (const value of ['not json', '"EUR"', '12', 'true', '["5"]', '{"eur":"5"}', '{"EUR":["5"]}', '{"EUR":true}', 'a:1:{s:3:"EUR";', 'O:8:"stdClass":0:{}', 'a:1:{s:3:"EUR";O:8:"stdClass":0:{}}', 'C:11:"ArrayObject":0:{}', 'b:0;']) {
    assert.equal(fixedPrices([row(10, '{"EUR":"1"}'), row(11, value)]).code, 'oti_cart_prices_unreadable', value)
  }
  assert.ok(phpFunction('oti_cart_priced_currencies').includes("['allowed_classes' => false]"))
})

test('fixed prices: a failed database read is an error, never an empty list', () => {
  assert.equal(fixedPrices([], 'server has gone away').code, 'oti_cart_prices_unreadable')
  assert.equal(fixedPrices(null).code, 'oti_cart_prices_unreadable')
})

test('usage_limit_reached is 1 exactly where the shop\'s front-end query leaves the rule out', () => {
  const query = (rules(`return [];`) as { queries: string[] }).queries[0]!
  const expression = /(CASE WHEN .*? END) AS usage_limit_reached/.exec(query)![1]!
  assert.equal(expression, 'CASE WHEN (usage_limits > used_limits OR used_limits IS NULL OR usage_limits = 0) THEN 0 ELSE 1 END')
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE r (usage_limits INTEGER, used_limits INTEGER)')
  const reached = (limit: number | null, used: number | null) => {
    db.exec('DELETE FROM r')
    db.prepare('INSERT INTO r VALUES (?, ?)').run(limit, used)
    return Number((db.prepare(`SELECT ${expression} AS reached FROM r`).get() as { reached: number }).reached)
  }
  const cases: Array<[number | null, number | null, number]> = [
    [0, 0, 0], [0, 500, 0], [null, null, 0], [null, 3, 1], [5, null, 0], [5, 4, 0], [5, 5, 1], [5, 6, 1],
  ]
  for (const [limit, used, expected] of cases) assert.equal(reached(limit, used), expected, `limit ${limit}, used ${used}`)
})

// I3
function redacted(conditions: string | null) {
  const out = rules(`return [['id' => '3', 'conditions' => ${conditions === null ? 'null' : `json_decode(${JSON.stringify(JSON.stringify(conditions))})`}]];`) as { code: number | string; data: { rules: Array<{ conditions: string | null }> } | null }
  return out.data === null ? out.code : out.data.rules[0]!.conditions
}

test('rule conditions leave the shop with options only for cart_item_products and user_role; any other type is named and nothing more', () => {
  const stored = JSON.stringify({
    1: { type: 'cart_item_products', options: { operator: 'in_list', value: ['157607'], qty: '1', product_variants: [] } },
    2: { type: 'cart_coupon', options: { operator: 'custom_coupon', custom_value: 'SECRET-COUPON' } },
    3: { type: 'user_email', options: { value: 'someone@example.test' } },
    4: { type: 'user_list', options: { value: ['42'] }, extra: 'someone' },
  })
  assert.deepEqual(JSON.parse(redacted(stored) as string), {
    1: { type: 'cart_item_products', options: { operator: 'in_list', value: ['157607'], qty: '1', product_variants: [] } },
    2: { type: 'cart_coupon' }, 3: { type: 'user_email' }, 4: { type: 'user_list' },
  })
  assert.equal(redacted(JSON.stringify([{ type: 'purchase_spent', options: { amount: '5' } }])), '[{"type":"purchase_spent"}]')
})

test('a user_role condition keeps its operator and roles and no other option', () => {
  const options = { operator: 'not_in_list', value: ['wholesale', 'woo_discount_rules_guest'], custom_value: 'SECRET-COUPON', note: 'someone@example.test' }
  assert.equal(redacted(JSON.stringify([{ type: 'user_role', options, extra: 'x' }])), '[{"type":"user_role","options":{"operator":"not_in_list","value":["wholesale","woo_discount_rules_guest"]}}]')
  assert.equal(redacted(JSON.stringify([{ type: 'user_role' }])), '[{"type":"user_role"}]')
  assert.equal(redacted(JSON.stringify([{ type: 'user_role', options: 'x' }])), '[{"type":"user_role"}]')
  for (const empty of [null, '', '[]']) assert.equal(redacted(empty), empty)
  assert.equal(redacted('{}'), '{}')
})

test('conditions that cannot be read fail the rules read rather than leave the shop unredacted', () => {
  for (const bad of ['not json', '"text"', '5', '[1]', '{"1":{"options":{}}}', '{"1":{"type":5}}']) assert.equal(redacted(bad), 'oti_cart_rules_unreadable', bad)
})
