import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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

test('the plugin is 1.6.0, in the header and in what the probe reports, and has no syntax error', () => {
  assert.match(PHP, /^\s*\*\s*Version:\s+1\.6\.0\s*$/m)
  assert.match(PHP, /'plugin_version' => '1\.6\.0'/)
  const lint = spawnSync('php', ['-l', 'lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php'], { encoding: 'utf8' })
  assert.equal(lint.status, 0, lint.stdout + lint.stderr)
})

test('both routes are GET only and use the signed permission callback', () => {
  for (const [route, callback] of [['/cart-reference/discount-rules', 'oti_handle_cart_discount_rules'], ['/cart-reference/customer-roles', 'oti_handle_cart_customer_roles']]) {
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

function verify(input: { method?: string; route?: string; ts: number; signature: string }) {
  return php(`${STUBS}
function oti_claim_nonce($scope, $nonce, $window) { if (isset($GLOBALS['used'][$scope . $nonce])) { return false; } $GLOBALS['used'][$scope . $nonce] = true; return true; }
${phpFunction('oti_verify_cart_reference_signature')}
$r = new WP_REST_Request(${JSON.stringify(input.method ?? 'GET')}, ${JSON.stringify(input.route ?? '/oti/v1/cart-reference/discount-rules')}, ['x-oti-signature' => ${JSON.stringify(input.signature)}, 'x-oti-timestamp' => ${JSON.stringify(String(input.ts))}, 'x-oti-nonce' => ${JSON.stringify(NONCE)}]);
$a = oti_verify_cart_reference_signature($r);
$b = oti_verify_cart_reference_signature($r);
echo json_encode(['first' => $a === true ? 'ok' : $a->code, 'second' => $b === true ? 'ok' : $b->code]);`)
}

test('the signature binds method, path, timestamp and a single-use nonce inside 60 seconds', () => {
  const ts = now()
  assert.deepEqual(verify({ ts, signature: sign(ts, 'GET', RULES) }), { first: 'ok', second: 'oti_cart_replayed' })
  assert.equal(verify({ ts, route: '/oti/v1/cart-reference/customer-roles', signature: sign(ts, 'GET', ROLES) }).first, 'ok')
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

test('neither handler writes anything', () => {
  const body = phpFunction('oti_handle_cart_discount_rules') + phpFunction('oti_handle_cart_customer_roles')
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
