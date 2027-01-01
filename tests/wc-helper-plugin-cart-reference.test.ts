import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

/**
 * THE COMPANION PLUGIN'S CART REFERENCE ROUTES (both read only), RUN FOR REAL: each PHP function is lifted out of the plugin and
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

test('the plugin is 1.8.1, in the header and in what the probe reports, and has no syntax error', () => {
  assert.match(PHP, /^\s*\*\s*Version:\s+1\.8\.1\s*$/m)
  assert.match(PHP, /'plugin_version' => '1\.8\.1'/)
  const lint = spawnSync('php', ['-l', 'lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php'], { encoding: 'utf8' })
  assert.equal(lint.status, 0, lint.stdout + lint.stderr)
})

test('the routes are GET only and use the signed permission callback', () => {
  for (const [route, callback] of [['/cart-reference/discount-rules', 'oti_handle_cart_discount_rules'], ['/cart-reference/customer-roles', 'oti_handle_cart_customer_roles'], ['/cart-reference/fixed-price-products', 'oti_handle_cart_fixed_price_products'], ['/cart-reference/catalogue-map', 'oti_handle_cart_catalogue_map']]) {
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
  const map = '/oti/v1/cart-reference/catalogue-map'
  assert.equal(verify({ ts, route: map, signature: sign(ts, 'GET', `/wp-json${map}`) }).first, 'ok')
  assert.equal(verify({ ts, route: map, signature: sign(ts, 'GET', RULES) }).first, 'oti_cart_bad_sig')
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
  assert.deepEqual(columns, ['id', 'enabled', 'deleted', 'exclusive', 'priority', 'apply_to', 'filters', 'conditions', 'product_adjustments', 'cart_adjustments', 'buy_x_get_x_adjustments', 'buy_x_get_y_adjustments', 'bulk_adjustments', 'set_adjustments', 'other_discounts', 'date_from', 'date_to', 'usage_limits', 'rule_language', 'additional', 'max_discount_sum', 'discount_type', 'modified_on', 'title', 'usage_limit_reached'])
})

test('a title leaves the shop only for a cart rule that shows no cart label, as cart_title', () => {
  const row = (id: string, column: string, adjustment: string) => `['id' => '${id}', 'title' => 'Title ${id}', '${column}' => '${adjustment}']`
  const out = rules(`return [${[
    row('1', 'product_adjustments', '{"apply_as_cart_rule":"1","cart_label":""}'),
    row('2', 'bulk_adjustments', '{"apply_as_cart_rule":1,"cart_label":"0"}'),
    row('3', 'product_adjustments', '{"apply_as_cart_rule":"1","cart_label":"Shown"}'),
    row('4', 'product_adjustments', '{"cart_label":""}'),
  ].join(', ')}];`) as { data: { rules: Record<string, string>[] } }
  assert.deepEqual(out.data.rules.map((r) => [r.id, r.title, r.cart_title]), [['1', undefined, 'Title 1'], ['2', undefined, 'Title 2'], ['3', undefined, undefined], ['4', undefined, undefined]])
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
  const body = phpFunction('oti_handle_cart_discount_rules') + phpFunction('oti_handle_cart_customer_roles') + phpFunction('oti_handle_cart_fixed_price_products') + phpFunction('oti_cart_priced_currencies') + phpFunction('oti_handle_cart_catalogue_map') + phpFunction('oti_cart_translation_groups')
  for (const forbidden of ['update_option', 'add_option', 'delete_option', 'update_meta', 'update_user', '->insert(', '->update(', '->delete(', '->query(', '->save(']) {
    assert.ok(!body.includes(forbidden), forbidden)
  }
})

const SIGNED_READS = ['/oti/v1/aelia-rates', '/oti/v1/incumbents', '/oti/v1/cart-reference/discount-rules', '/oti/v1/cart-reference/customer-roles', '/oti/v1/cart-reference/fixed-price-products', '/oti/v1/cart-reference/catalogue-map', '/oti/v1/product-master/translation-groups', '/oti/v1/product-master/product/(?P<id>\\d+)', '/oti/v1/product-master/terms']

function postDispatch(route: string, status: number) {
  return php(`${STUBS}
const OTI_FX_NAMESPACE = 'oti/v1';
$GLOBALS['actions'] = [];
function do_action($name, $arg = null) { $GLOBALS['actions'][] = [$name, $arg]; }
class FakeResponse { public $headers = []; function __construct(public $status) {} function header($k, $v) { $this->headers[$k] = $v; } }
${phpFunction('oti_mark_response_uncacheable')}
${phpFunction('oti_never_cache_signed_reads')}
$r = oti_never_cache_signed_reads(new FakeResponse(${status}), null, new WP_REST_Request('GET', ${JSON.stringify(route)}));
echo json_encode(['headers' => (object) $r->headers, 'actions' => $GLOBALS['actions'], 'donotcache' => defined('DONOTCACHEPAGE') && DONOTCACHEPAGE === true]);`)
}

for (const route of SIGNED_READS) {
  test(`no answer of ${route} may be cached, a refusal included`, () => {
    for (const status of [200, 401, 500]) {
      assert.deepEqual(postDispatch(route, status), { headers: { 'Cache-Control': 'no-store, no-cache, private' }, actions: [['litespeed_control_set_nocache', 'oti signed read']], donotcache: true })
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

// --- The catalogue map ---

type Shop = {
  posts: [id: number, type: string, status: string, parent: number][]
  skus?: [post: number, sku: string][]
  terms?: [termTaxonomyId: number, termId: number, taxonomy: string, parent: number, description: string][]
  related?: [object: number, termTaxonomyId: number][]
  names?: [termId: number, slug: string][]
  termMeta?: [termId: number, key: string, value: string][]
  meta?: [post: number, key: string, value: string][]
}
const serialised = (members: Record<string, number>) => `a:${Object.keys(members).length}:{${Object.entries(members).map(([k, v]) => `s:${k.length}:"${k}";i:${v};`).join('')}}`
const group = (ttid: number, taxonomy: 'post_translations' | 'term_translations', members: Record<string, number>): NonNullable<Shop['terms']>[number] => [ttid, ttid, taxonomy, 0, serialised(members)]

/** Runs the handler's own queries on a small database, then the handler on what they returned. */
function catalogue(shop: Shop, options: { language?: string | null; failing?: number; nothing?: number } = {}) {
  const run = (answers: Record<string, unknown[]>) => php(`${STUBS}
${options.language === null ? '' : `function pll_default_language() { return ${JSON.stringify(options.language ?? 'en')}; }`}
class FakeWpdb { public $posts = 'wp_posts'; public $postmeta = 'wp_postmeta'; public $term_taxonomy = 'wp_term_taxonomy'; public $term_relationships = 'wp_term_relationships'; public $terms = 'wp_terms'; public $termmeta = 'wp_termmeta';
  public $last_error = ''; public $queries = [];
  function get_results($q, $output = null) { $n = count($this->queries); $this->queries[] = $q;
    $this->last_error = $n === ${options.failing ?? -1} ? 'server has gone away' : '';
    if ($n === ${options.nothing ?? -1}) { return null; }
    $answers = json_decode(${JSON.stringify(JSON.stringify(answers)).replaceAll('$', '\\$')}, true);
    return $answers[$q] ?? []; } }
$wpdb = new FakeWpdb();
if (!defined('ARRAY_A')) { define('ARRAY_A', 'ARRAY_A'); }
${phpFunction('oti_cart_translation_groups')}
${phpFunction('oti_handle_cart_catalogue_map')}
$resp = oti_handle_cart_catalogue_map(new WP_REST_Request('GET', '/oti/v1/cart-reference/catalogue-map'));
echo json_encode(['code' => $resp instanceof WP_Error ? $resp->code : $resp->status, 'data' => $resp instanceof WP_Error ? null : $resp->data, 'queries' => $wpdb->queries]);`) as { code: number | string; data: Record<string, unknown> | null; queries: string[] }

  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE wp_posts (ID INTEGER, post_type TEXT, post_status TEXT, post_parent INTEGER, post_title TEXT); CREATE TABLE wp_postmeta (post_id INTEGER, meta_key TEXT, meta_value TEXT)')
  db.exec('CREATE TABLE wp_term_taxonomy (term_taxonomy_id INTEGER, term_id INTEGER, taxonomy TEXT, parent INTEGER, description TEXT); CREATE TABLE wp_term_relationships (object_id INTEGER, term_taxonomy_id INTEGER)')
  db.exec('CREATE TABLE wp_terms (term_id INTEGER, slug TEXT, name TEXT); CREATE TABLE wp_termmeta (meta_id INTEGER PRIMARY KEY, term_id INTEGER, meta_key TEXT, meta_value TEXT)')
  for (const [termId, slug] of shop.names ?? []) db.prepare('INSERT INTO wp_terms VALUES (?, ?, ?)').run(termId, slug, `Name of term ${termId}`)
  for (const row of shop.termMeta ?? []) db.prepare('INSERT INTO wp_termmeta (term_id, meta_key, meta_value) VALUES (?, ?, ?)').run(...row)
  for (const [id, type, status, parent] of shop.posts) db.prepare('INSERT INTO wp_posts VALUES (?, ?, ?, ?, ?)').run(id, type, status, parent, `Name of ${id}`)
  for (const [post, sku] of shop.skus ?? []) {
    db.prepare('INSERT INTO wp_postmeta VALUES (?, ?, ?)').run(post, '_sku', sku)
    db.prepare('INSERT INTO wp_postmeta VALUES (?, ?, ?)').run(post, '_price', '12.34')
  }
  for (const row of shop.meta ?? []) db.prepare('INSERT INTO wp_postmeta VALUES (?, ?, ?)').run(...row)
  for (const row of shop.terms ?? []) db.prepare('INSERT INTO wp_term_taxonomy VALUES (?, ?, ?, ?, ?)').run(...row)
  for (const row of shop.related ?? []) db.prepare('INSERT INTO wp_term_relationships VALUES (?, ?)').run(...row)

  // The first pass only collects the queries; each is then run for real and answered with text values, as wpdb gives them.
  const { queries } = run({})
  const answers = Object.fromEntries(queries.map((query) => [query, (db.prepare(query).all() as Record<string, unknown>[]).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? null : String(v)])))]))
  return run(answers)
}

/** The relationships that make ids members of the translation group row `termTaxonomyId`. */
const members = (termTaxonomyId: number, ...ids: number[]): [number, number][] => ids.map((id) => [id, termTaxonomyId])

const product = (id: string, over: Record<string, unknown> = {}) => ({ id, parent_id: null, variation: false, sku: null, group: null, sellable: true, category_ids: [], brand_ids: [], shipping_class: null, origin_codes: [], virtual: false, ...over })
const variation = (id: string, parent: string | null, over: Record<string, unknown> = {}) => product(id, { parent_id: parent, variation: true, ...over })

const SHOP_DB: Shop = {
  posts: [
    [10, 'product', 'publish', 0], [11, 'product', 'publish', 0], [20, 'product', 'draft', 0], [30, 'product', 'private', 0], [40, 'product', 'publish', 0],
    [21, 'product_variation', 'publish', 20], [22, 'product_variation', 'publish', 0], [41, 'product_variation', 'publish', 40], [42, 'product_variation', 'private', 40], [51, 'product_variation', 'publish', 50],
    [50, 'product', 'trash', 0], [60, 'product', 'auto-draft', 0], [70, 'post', 'publish', 0], [80, 'shop_coupon', 'publish', 0],
  ],
  skus: [[10, 'ABC'], [11, 'ABC'], [41, 'VAR-1'], [40, ''], [50, 'GONE'], [70, 'NOT-A-PRODUCT']],
  terms: [
    // Categories: 100 (en copy, the higher id) and 90 (de) are one group, 110 is its child; 120/121 are a group with no English member.
    [1, 90, 'product_cat', 0, 'A German category name'], [2, 100, 'product_cat', 0, ''], [3, 110, 'product_cat', 100, ''], [4, 121, 'product_cat', 0, ''], [5, 120, 'product_cat', 0, ''],
    [6, 200, 'pwb-brand', 0, ''], [7, 201, 'pwb-brand', 0, ''], [8, 300, 'product_tag', 0, ''],
    group(500, 'term_translations', { de: 90, en: 100 }), group(501, 'term_translations', { de: 121, fr: 120 }), group(502, 'term_translations', { en: 201, de: 999 }),
    // Posts: 10 (de) and 11 (en); a group of pages that holds nothing listed.
    group(600, 'post_translations', { de: 10, en: 11 }), group(601, 'post_translations', { en: 70, de: 71 }), group(602, 'post_translations', { en: 41 }),
    [603, 603, 'post_translations', 0, 'a:2:{s:2:"de";i:40;s:4:"sync";a:1:{s:2:"de";s:2:"en";}}'],
  ],
  related: [
    [10, 1], [11, 2], [11, 3], [11, 6], [11, 8], [40, 4], [41, 2], [20, 7], [50, 2], [70, 2],
    ...members(500, 90, 100), ...members(501, 121, 120), ...members(502, 201), ...members(600, 10, 11), ...members(601, 70), ...members(602, 41), ...members(603, 40),
  ],
}

test('catalogue map: every product and variation that is not trash, with translation groups, sellability and its own terms only', () => {
  const out = catalogue(SHOP_DB)
  assert.equal(out.code, 200)
  assert.deepEqual(out.data, {
    ok: true,
    default_language: 'en',
    products: [
      product('10', { sku: 'ABC', group: '11', category_ids: ['90'] }),
      product('11', { sku: 'ABC', group: '11', category_ids: ['100', '110'], brand_ids: ['200'] }),
      product('20', { sellable: false, brand_ids: ['201'] }),
      variation('21', '20', { sellable: false }),
      variation('22', null, { sellable: false }),
      product('30', { sellable: false }),
      product('40', { group: '40', category_ids: ['121'] }),
      variation('41', '40', { sku: 'VAR-1', group: '41' }),
      variation('42', '40', { sellable: false }),
      variation('51', '50', { sellable: false }),
    ],
    categories: [
      { id: '90', parent_id: null, group: '100' }, { id: '100', parent_id: null, group: '100' }, { id: '110', parent_id: '100', group: null },
      { id: '120', parent_id: null, group: '120' }, { id: '121', parent_id: null, group: '120' },
    ],
    brands: [{ id: '200', group: null }, { id: '201', group: '201' }],
  })
  // No name, title or price reaches the answer, and the number of queries does not depend on the number of products.
  assert.doesNotMatch(JSON.stringify(out.data), /Name of|German category|12\.34|NOT-A-PRODUCT|GONE/)
  assert.equal(out.queries.length, 8)
  assert.equal(catalogue({ posts: [[1, 'product', 'publish', 0]] }).queries.length, 8)
})

test('catalogue map: without Polylang every group is null, and without brands the list is empty', () => {
  const out = catalogue({ posts: [[10, 'product', 'publish', 0]], terms: [[1, 100, 'product_cat', 0, '']], related: [[10, 1]] }, { language: null })
  assert.deepEqual(out.data, { ok: true, default_language: null, products: [product('10', { category_ids: ['100'] })], categories: [{ id: '100', parent_id: null, group: null }], brands: [] })
})

// The shape read on the live shop: Polylang leaves a second row behind with no relationships (`count` 0).
test('catalogue map: membership is the relationships, so a stale group row changes nothing', () => {
  const ids = [15, 3131, 3134, 3137]
  const out = catalogue({
    posts: [[1, 'product', 'publish', 0]],
    terms: [
      ...ids.map((id): NonNullable<Shop['terms']>[number] => [id, id, 'product_cat', 0, '']),
      group(3130, 'term_translations', { en: 15, de: 3131, fr: 3134, es: 3137 }),
      group(3135, 'term_translations', { en: 3134 }),
    ],
    related: members(3130, ...ids),
  })
  assert.equal(out.code, 200)
  assert.deepEqual(out.data!.categories, ids.map((id) => ({ id: String(id), parent_id: null, group: '15' })))
})

const POSTS: Shop['posts'] = [[10, 'product', 'publish', 0], [11, 'product', 'publish', 0], [12, 'product', 'publish', 0]]
const groupsOf = (out: ReturnType<typeof catalogue>) => (out.data!.products as { group: string | null }[]).map((p) => p.group)

test('catalogue map: the group is the default language member where it is one, else the lowest member', () => {
  const read = (description: string, related = members(600, 11, 12)) => groupsOf(catalogue({ posts: POSTS, terms: [[600, 600, 'post_translations', 0, description]], related }))
  assert.deepEqual(read(serialised({ de: 11, en: 12 })), [null, '12', '12'])
  // The description names a default-language id that is no member of the group, or none at all.
  for (const description of [serialised({ de: 11, en: 10 }), serialised({ de: 11, fr: 12 }), serialised({ en: 0 }), 'a:1:{s:2:"en";s:3:"ten";}', 'a:0:{}']) {
    assert.deepEqual(read(description), [null, '11', '11'], description)
  }
})

test('catalogue map: a group that cannot be decoded, or an object in two groups, fails the whole read', () => {
  for (const description of ['', 'junk', 'b:0;', 's:2:"en";', 'a:1:{s:2:"en";', 'O:8:"stdClass":0:{}']) {
    const kinds: [taxonomy: string, terms: NonNullable<Shop['terms']>, related: NonNullable<Shop['related']>][] = [
      ['post_translations', [], members(600, 10)],
      ['term_translations', [[100, 100, 'product_cat', 0, '']], members(600, 100)],
    ]
    for (const [taxonomy, terms, related] of kinds) {
      const shop: Shop = { posts: POSTS, terms: [...terms, [600, 600, taxonomy, 0, description]], related }
      assert.equal(catalogue(shop).code, 'oti_cart_catalogue_unreadable', `${taxonomy} ${description}`)
    }
  }
  const two: Shop = { posts: POSTS, terms: [group(600, 'post_translations', { en: 10, de: 11 }), group(601, 'post_translations', { en: 12 })], related: [...members(600, 10, 11), ...members(601, 12, 11)] }
  assert.equal(catalogue(two).code, 'oti_cart_catalogue_unreadable')
  // A group with no listed member (a page's) is not decoded at all.
  assert.equal(catalogue({ posts: POSTS, terms: [[600, 600, 'post_translations', 0, 'junk']], related: members(600, 70) }).code, 200)
  assert.ok(phpFunction('oti_cart_translation_groups').includes("['allowed_classes' => false]"))
})

test('catalogue map: a post and a term with the same id stay in their own translation groups', () => {
  const out = catalogue({
    posts: [[90, 'product', 'publish', 0], [100, 'product', 'publish', 0]],
    terms: [
      [1, 90, 'product_cat', 0, ''], [2, 100, 'product_cat', 0, ''],
      group(500, 'term_translations', { en: 100, de: 90 }), group(600, 'post_translations', { en: 90, de: 100 }),
    ],
    related: [...members(500, 90, 100), ...members(600, 90, 100)],
  })
  assert.equal(out.code, 200)
  assert.deepEqual(groupsOf(out), ['90', '90'])
  assert.deepEqual(out.data!.categories, [{ id: '90', parent_id: null, group: '100' }, { id: '100', parent_id: null, group: '100' }])
})

test('catalogue map: a database error in any of its queries is an error, never a partial list', () => {
  for (let query = 0; query < 8; query++) {
    assert.equal(catalogue(SHOP_DB, { failing: query }).code, 'oti_cart_catalogue_unreadable', `error in query ${query}`)
    assert.equal(catalogue(SHOP_DB, { nothing: query }).code, 'oti_cart_catalogue_unreadable', `no result of query ${query}`)
  }
})

test('catalogue map: the shipping class of a row, a variation without one taking its parent\'s, and the origin codes of the product, a variation its parent\'s', () => {
  const out = catalogue({
    posts: [[1, 'product', 'publish', 0], [2, 'product_variation', 'publish', 1], [3, 'product_variation', 'publish', 1], [4, 'product', 'publish', 0], [5, 'product', 'publish', 0]],
    terms: [[10, 900, 'product_shipping_class', 0, ''], [11, 901, 'product_shipping_class', 0, ''], [20, 800, 'origin', 0, ''], [21, 801, 'origin', 0, ''], [22, 802, 'origin', 0, '']],
    names: [[900, 'large-items'], [901, 'small-items'], [800, 'origin-a'], [801, 'origin-b'], [802, 'origin-without-code']],
    termMeta: [[800, 'origin_code', '3PL'], [801, 'origin_code', 'CBG'], [801, 'other', 'x']],
    // A relationship of a variation with an origin is not read: the shop asks the parent.
    related: [[1, 10], [3, 11], [1, 20], [4, 20], [4, 21], [5, 22], [2, 21]],
  })
  assert.equal(out.code, 200)
  const products = out.data!.products as { id: string; shipping_class: string | null; origin_codes: string[] }[]
  assert.deepEqual(products.map((p) => [p.id, p.shipping_class, p.origin_codes]), [
    ['1', 'large-items', ['3PL']], ['2', 'large-items', ['3PL']], ['3', 'small-items', ['3PL']], ['4', null, ['3PL', 'CBG']], ['5', null, ['']],
  ])
  assert.doesNotMatch(JSON.stringify(out.data), /Name of term/)
})

test('catalogue map: a failed read of the shipping classes or the origins fails the whole read', () => {
  const shop: Shop = { posts: [[1, 'product', 'publish', 0]] }
  for (const failing of [4, 5]) {
    assert.equal(catalogue(shop, { failing }).code, 'oti_cart_catalogue_unreadable', `query ${failing}`)
    assert.equal(catalogue(shop, { nothing: failing }).code, 'oti_cart_catalogue_unreadable', `query ${failing}`)
  }
})

test('catalogue map: virtual is the product\'s or variation\'s own _virtual meta, never its parent\'s', () => {
  const out = catalogue({
    posts: [[1, 'product', 'publish', 0], [2, 'product_variation', 'publish', 1], [3, 'product_variation', 'publish', 1], [4, 'product', 'publish', 0], [5, 'product', 'publish', 0]],
    meta: [[1, '_virtual', 'yes'], [3, '_virtual', 'yes'], [4, '_virtual', 'no'], [5, '_downloadable', 'yes']],
  })
  assert.equal(out.code, 200)
  assert.deepEqual((out.data!.products as { id: string; virtual: boolean }[]).map((p) => [p.id, p.virtual]), [['1', true], ['2', false], ['3', true], ['4', false], ['5', false]])
})

test('catalogue map: a failed read of the virtual products fails the whole read', () => {
  const shop: Shop = { posts: [[1, 'product', 'publish', 0]] }
  assert.equal(catalogue(shop, { failing: 7 }).code, 'oti_cart_catalogue_unreadable')
  assert.equal(catalogue(shop, { nothing: 7 }).code, 'oti_cart_catalogue_unreadable')
})
