import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * THE HELPER PLUGIN'S ANSWERS ARE NEVER CACHEABLE (1.5.4). The store's page cache keeps REST answers, so a signed read could be served again, also to an
 * unsigned request. The PHP functions are lifted out of the plugin and RUN with the few WordPress functions they call stubbed; that WordPress passes every
 * sent REST answer (a permission_callback refusal included) through `rest_post_dispatch` is WordPress core behaviour and is not executed here.
 */
const PHP = readFileSync('lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php', 'utf8')
const NO_STORE = 'no-store, no-cache, private'

function phpFunction(name: string): string {
  const start = PHP.indexOf(`    function ${name}(`)
  assert.ok(start > 0, `${name} exists`)
  return PHP.slice(start, PHP.indexOf('\n    }\n', start) + 7)
}
const php = (program: string) => {
  const result = spawnSync('php', ['-d', 'display_errors=1'], { input: `<?php\n${program}`, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return JSON.parse(result.stdout) as Record<string, unknown>
}

const STUBS = `
const OTI_FX_NAMESPACE = 'oti/v1';
$GLOBALS['actions'] = [];
function do_action($name, ...$args) { $GLOBALS['actions'][] = [$name, $args]; }
class WP_REST_Response { public $headers = []; function __construct(public $status = 200) {} function header($k, $v) { $this->headers[$k] = $v; } }
class WP_REST_Request { function __construct(public $m, public $route) {} function get_method() { return $this->m; } function get_route() { return $this->route; } }
`

function dispatch(method: string, route: string, status: number, stubs = STUBS) {
  return php(`${stubs}
${phpFunction('oti_mark_response_uncacheable')}
${phpFunction('oti_never_cache_signed_reads')}
$in = new WP_REST_Response(${status});
$out = oti_never_cache_signed_reads($in, null, new WP_REST_Request(${JSON.stringify(method)}, ${JSON.stringify(route)}));
echo json_encode(['same' => $out === $in, 'headers' => (object) $out->headers, 'status' => $out->status, 'nocachepage' => defined('DONOTCACHEPAGE') && DONOTCACHEPAGE === true,
  'actions' => array_column($GLOBALS['actions'], 0)]);`)
}

const MARKED = { same: true, headers: { 'Cache-Control': NO_STORE }, nocachepage: true, actions: ['litespeed_control_set_nocache'] }
const UNTOUCHED = { same: true, headers: {}, nocachepage: false, actions: [] }

test('every answer in the plugin namespace is marked: success, each kind of refusal, a missing route, and a plain GET answered as another method', () => {
  for (const [method, route, status] of [
    ['GET', '/oti/v1/aelia-rates', 200], ['GET', '/oti/v1/aelia-rates', 401], ['GET', '/oti/v1/aelia-rates', 404],
    ['GET', '/oti/v1/incumbents', 200], ['GET', '/oti/v1/incumbents', 401], ['HEAD', '/oti/v1/incumbents', 200],
    ['GET', '/oti/v1/invoice-pdf/12', 403], ['GET', '/oti/v1/invoice-pdf/12', 503], ['GET', '/oti/v1/no-such-route', 404],
    ['GET', '/OTI/V1/incumbents/', 401], ['GET', '/oti/v1', 200], ['GET', '/oti/v1/', 200], ['POST', '/oti/v1/aelia-rates', 404],
  ] as const) {
    assert.deepEqual(dispatch(method, route, status), { ...MARKED, status }, `${method} ${route} ${status}`)
  }
})

test('other namespaces are left alone', () => {
  for (const route of ['/wc/v3/orders', '/oti/v10/aelia-rates', '/oti/v1x', '/wp/v2/posts', '/']) {
    assert.deepEqual(dispatch('GET', route, 200), { ...UNTOUCHED, status: 200 }, route)
  }
})

test('DONOTCACHEPAGE already defined is left alone, and output without a REST response (the PDF) is marked too', () => {
  const result = php(`${STUBS}
define('DONOTCACHEPAGE', false);
${phpFunction('oti_mark_response_uncacheable')}
$out = oti_mark_response_uncacheable(null, 'why');
echo json_encode(['out' => $out, 'defined' => DONOTCACHEPAGE, 'actions' => $GLOBALS['actions']]);`)
  assert.deepEqual(result, { out: null, defined: false, actions: [['litespeed_control_set_nocache', ['why']]] })
})

test('the filter is registered on rest_post_dispatch with the request, every GET route is in the filtered namespace, and the PDF output marks itself before exit', () => {
  assert.match(PHP, /^add_filter\('rest_post_dispatch', 'oti_never_cache_signed_reads', 10, 3\);$/m)
  const gets = [...PHP.matchAll(/register_rest_route\(([A-Z_]+), '([^']+)', \[\s*'methods'\s*=>\s*'GET'/g)]
  assert.deepEqual(gets.map((m) => [m[1], m[2]]), [['OTI_FX_NAMESPACE', '/aelia-rates'], ['OTI_FX_NAMESPACE', '/invoice-pdf/(?P<order_id>\\d+)'], ['OTI_FX_NAMESPACE', '/incumbents'],
    ...['discount-rules', 'customer-roles', 'fixed-price-products', 'catalogue-map'].map((r) => ['OTI_FX_NAMESPACE', `/cart-reference/${r}`]),
    ...['translation-groups', 'product/(?P<id>\\d+)', 'terms'].map((r) => ['OTI_FX_NAMESPACE', `/product-master/${r}`])])
  assert.match(phpFunction('oti_proxy_invoice_pdf'), /oti_mark_response_uncacheable\(null[\s\S]*echo \$pdf;\s*exit;/)
})

test('the plugin is 1.5.4 or later, in the header and in what the probe reports, and the file has no syntax error', () => {
  const version = /^\s*\*\s*Version:\s+(\d+)\.(\d+)\.(\d+)\s*$/m.exec(PHP)!
  const [major, minor, patch] = version.slice(1).map(Number)
  assert.ok(major! > 1 || minor! > 5 || (minor === 5 && patch! >= 4), `version ${version.slice(1).join('.')}`)
  assert.ok(PHP.includes(`'plugin_version' => '${version.slice(1).join('.')}'`), 'the probe reports the header version')
  const lint = spawnSync('php', ['-l', 'lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php'], { encoding: 'utf8' })
  assert.equal(lint.status, 0, lint.stdout + lint.stderr)
})
