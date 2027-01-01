import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { productMasterReadPort } from '@/lib/domain/product-master/import/read'

/** An answer of the plugin as JSON.parse gives it: its shape is what the tests assert. */
type Parsed = ReturnType<typeof JSON.parse>

/**
 * THE COMPANION PLUGIN'S PRODUCT MASTER ROUTES (read only), RUN FOR REAL: the module is lifted out of the plugin and executed by the php binary
 * with the WordPress functions it calls stubbed. Its SQL runs on a small database (sqlite, reached from PHP through python3), so that joins,
 * filters and ordering are observed rather than assumed. Pattern: tests/wc-helper-plugin-cart-reference.test.ts.
 */
const PHP = readFileSync('lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php', 'utf8')
const SECRET = 'shared-secret'
const NONCE = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

const MODULE = (() => {
  const start = PHP.indexOf(' * Module 5c — Product master reads')
  const end = PHP.indexOf(' * Signed GET reads are never cached')
  assert.ok(start > 0 && end > start, 'the module is where the test looks for it')
  return PHP.slice(PHP.lastIndexOf('/* ====', start), PHP.lastIndexOf('/* ====', end))
})()

function phpFunction(name: string): string {
  const start = PHP.indexOf(`    function ${name}(`)
  assert.ok(start > 0, `${name} exists`)
  return PHP.slice(start, PHP.indexOf('\n    }\n', start) + 7)
}

const php = (program: string) => {
  const result = spawnSync('php', ['-d', 'display_errors=1'], { input: `<?php\n${program}`, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  assert.equal(result.status, 0, result.stdout.slice(0, 4000) + result.stderr)
  return JSON.parse(result.stdout) as Record<string, unknown>
}

/** A shop: posts and their meta, terms with their taxonomies, what is filed where, and the attribute list. */
type Shop = {
  posts?: [id: number, type: string, status: string, parent: number, title: string, extra?: Partial<{ name: string; excerpt: string; content: string; menuOrder: number; modified: string; password: string }>][]
  meta?: [post: number, key: string, value: string][]
  terms?: [id: number, taxonomy: string, slug: string, name: string, extra?: Partial<{ parent: number; description: string }>][]
  filed?: [object: number, term: number][]
  termMeta?: [term: number, key: string, value: string][]
  attributes?: [name: string, label: string, type: string, orderBy: string][]
}

function database(shop: Shop): { path: string; drop: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'pm-shop-'))
  const path = join(dir, 'shop.db')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE wp_posts (ID INTEGER, post_type TEXT, post_status TEXT, post_parent INTEGER, post_title TEXT, post_name TEXT, post_excerpt TEXT, post_content TEXT, menu_order INTEGER, post_modified_gmt TEXT, post_password TEXT DEFAULT '');
    CREATE TABLE wp_postmeta (meta_id INTEGER PRIMARY KEY, post_id INTEGER, meta_key TEXT, meta_value TEXT);
    CREATE TABLE wp_terms (term_id INTEGER, name TEXT, slug TEXT);
    CREATE TABLE wp_term_taxonomy (term_taxonomy_id INTEGER, term_id INTEGER, taxonomy TEXT, description TEXT, parent INTEGER);
    CREATE TABLE wp_term_relationships (object_id INTEGER, term_taxonomy_id INTEGER, term_order INTEGER);
    CREATE TABLE wp_termmeta (meta_id INTEGER PRIMARY KEY, term_id INTEGER, meta_key TEXT, meta_value TEXT);
    CREATE TABLE wp_woocommerce_attribute_taxonomies (attribute_name TEXT, attribute_label TEXT, attribute_type TEXT, attribute_orderby TEXT)`)
  for (const [id, type, status, parent, title, extra] of shop.posts ?? []) {
    db.prepare('INSERT INTO wp_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, type, status, parent, title, extra?.name ?? `p-${id}`, extra?.excerpt ?? '', extra?.content ?? '', extra?.menuOrder ?? 0, extra?.modified ?? '2026-01-02 03:04:05', extra?.password ?? '')
  }
  for (const [post, key, value] of shop.meta ?? []) db.prepare('INSERT INTO wp_postmeta (post_id, meta_key, meta_value) VALUES (?, ?, ?)').run(post, key, value)
  for (const [id, taxonomy, slug, name, extra] of shop.terms ?? []) {
    db.prepare('INSERT INTO wp_terms VALUES (?, ?, ?)').run(id, name, slug)
    db.prepare('INSERT INTO wp_term_taxonomy VALUES (?, ?, ?, ?, ?)').run(id, id, taxonomy, extra?.description ?? '', extra?.parent ?? 0)
  }
  for (const [object, term] of shop.filed ?? []) db.prepare('INSERT INTO wp_term_relationships VALUES (?, ?, 0)').run(object, term)
  for (const [term, key, value] of shop.termMeta ?? []) db.prepare('INSERT INTO wp_termmeta (term_id, meta_key, meta_value) VALUES (?, ?, ?)').run(term, key, value)
  for (const row of shop.attributes ?? []) db.prepare('INSERT INTO wp_woocommerce_attribute_taxonomies VALUES (?, ?, ?, ?)').run(...row)
  db.close()
  return { path, drop: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Polylang's language terms: posts (`language`) 1-4, terms (`term_language`) 5-8, in the order en, de, fr, es. */
const LANGUAGES: NonNullable<Shop['terms']> = ['en', 'de', 'fr', 'es'].flatMap((code, i) => [
  [i + 1, 'language', code, code],
  [i + 5, 'term_language', `pll_${code}`, code],
] as NonNullable<Shop['terms']>)
const LANG = { en: 1, de: 2, fr: 3, es: 4 } as const
const TERM_LANG = { en: 5, de: 6, fr: 7, es: 8 } as const
const phpMap = (map: Record<string, number>) => `a:${Object.keys(map).length}:{${Object.entries(map).map(([k, v]) => `s:${k.length}:"${k}";i:${v};`).join('')}}`

const READER = `import json, sqlite3, sys
request = json.load(sys.stdin)
db = sqlite3.connect('file:' + request['db'] + '?mode=ro', uri=True)
db.row_factory = sqlite3.Row
try:
    rows = [{k: (None if row[k] is None else str(row[k])) for k in row.keys()} for row in db.execute(request['query'])]
    print(json.dumps({'rows': rows}))
except Exception as error:
    print(json.dumps({'error': str(error)}))`

/** Every way of writing that a handler, or a class it calls, could reach for. Each one that is called is noted. */
const WRITERS = ['update_option', 'add_option', 'delete_option', 'set_transient', 'delete_transient', 'set_site_transient', 'update_post_meta', 'add_post_meta', 'delete_post_meta', 'update_term_meta', 'add_term_meta', 'delete_term_meta', 'update_metadata', 'wp_insert_post', 'wp_update_post', 'wp_delete_post', 'wp_insert_term', 'wp_update_term', 'wp_delete_term', 'wp_set_object_terms', 'wp_set_post_terms']

const STUBS = (path: string, options: { translator?: string; shortcodes?: string[]; yoast?: unknown; fail?: string } = {}) => `
const OTI_FX_NAMESPACE = 'oti/v1';
define('ARRAY_A', 'ARRAY_A');
class WP_Error { public $code; public $status; function __construct($code, $message = '', $data = []) { $this->code = $code; $this->status = $data['status'] ?? null; } }
class WP_REST_Response { public $data; public $status; function __construct($data, $status = 200) { $this->data = $data; $this->status = $status; } }
class WP_REST_Request { function __construct(private $params = []) {} function get_param($n) { return $this->params[$n] ?? null; } }
class FakeWpdb { public $posts = 'wp_posts'; public $postmeta = 'wp_postmeta'; public $terms = 'wp_terms'; public $term_taxonomy = 'wp_term_taxonomy';
  public $term_relationships = 'wp_term_relationships'; public $termmeta = 'wp_termmeta'; public $options = 'wp_options'; public $prefix = 'wp_'; public $last_error = '';
  public $queries = [];
  function prepare($q, ...$a) { $i = 0; return preg_replace_callback('/%[sd]/', function ($m) use ($a, &$i) { $v = $a[$i++]; return $m[0] === '%d' ? (string) (int) $v : "'" . str_replace("'", "''", (string) $v) . "'"; }, $q); }
  function get_results($query, $output = null) { $this->queries[] = $query; $this->last_error = '';
    if (${JSON.stringify(options.fail ?? '')} !== '' && strpos($query, ${JSON.stringify(options.fail ?? '')}) !== false) { $this->last_error = 'gone'; return []; }
    $p = proc_open(['python3', '-I', '-c', ${JSON.stringify(READER).replace(/\$/g, '\\$')}], [0 => ['pipe', 'r'], 1 => ['pipe', 'w']], $pipes);
    fwrite($pipes[0], json_encode(['db' => ${JSON.stringify(path)}, 'query' => $query])); fclose($pipes[0]);
    $answer = json_decode(stream_get_contents($pipes[1]), true); fclose($pipes[1]); proc_close($p);
    if (!isset($answer['rows'])) { $this->last_error = $answer['error'] ?? 'no answer'; return null; }
    return $answer['rows']; }
}
$wpdb = new FakeWpdb();
$writes = [];
${WRITERS.map((name) => `function ${name}() { $GLOBALS['writes'][] = '${name}'; return true; }`).join('\n')}
function pll_default_language() { return 'en'; }
function wp_get_attachment_url($id) { return $id === 999 ? false : 'https://shop.example/u/' . $id . '.jpg'; }
function get_post_meta($id, $key, $single = false) { global $wpdb; $rows = $wpdb->get_results($wpdb->prepare("SELECT meta_value FROM wp_postmeta WHERE post_id = %d AND meta_key = %s", $id, $key)); return $rows ? $rows[0]['meta_value'] : ''; }
function get_option($k, $d = false) { return $k === 'wpseo_taxonomy_meta' ? json_decode(${JSON.stringify(JSON.stringify(options.yoast ?? {}))}, true) : $d; }
$shortcode_tags = array_fill_keys(json_decode(${JSON.stringify(JSON.stringify(options.shortcodes ?? []))}), 'cb');
${options.translator ?? ''}
`

function call(shop: Shop, handler: string, params: Record<string, string>, options: Parameters<typeof STUBS>[1] = {}) {
  const { path, drop } = database(shop)
  try {
    return php(`${STUBS(path, options)}
${phpFunction('oti_cart_translation_groups')}
${MODULE}
$resp = ${handler}(new WP_REST_Request(json_decode(${JSON.stringify(JSON.stringify(params))}, true)));
echo json_encode(['code' => $resp instanceof WP_Error ? $resp->code : $resp->status, 'status' => $resp instanceof WP_Error ? $resp->status : $resp->status, 'data' => $resp instanceof WP_Error ? null : $resp->data, 'queries' => $wpdb->queries, 'writes' => $writes], JSON_THROW_ON_ERROR);`) as unknown as { code: number | string; status: number; data: Parsed | null; queries: string[]; writes: string[] }
  } finally {
    drop()
  }
}

const ROUTES = [
  ['/product-master/translation-groups', 'oti_handle_pm_translation_groups'],
  ['/product-master/product/(?P<id>\\d+)', 'oti_handle_pm_product'],
  ['/product-master/terms', 'oti_handle_pm_terms'],
] as const

test('the plugin has no syntax error', () => {
  const lint = spawnSync('php', ['-l', 'lib/connectors/woocommerce/wp-plugin/onetwoinventory-helper.php'], { encoding: 'utf8' })
  assert.equal(lint.status, 0, lint.stdout + lint.stderr)
})

test('all three routes are GET only and use the signed permission callback', () => {
  for (const [route, callback] of ROUTES) {
    const registrations = PHP.split('register_rest_route(').slice(1).filter((block) => block.startsWith(`OTI_FX_NAMESPACE, '${route}'`))
    assert.equal(registrations.length, 1, route)
    const block = registrations[0]!.slice(0, registrations[0]!.indexOf(']);'))
    assert.match(block, /'methods'\s*=> 'GET',/)
    assert.match(block, /'permission_callback' => 'oti_verify_cart_reference_signature',/)
    assert.ok(block.includes(`'${callback}'`))
  }
  assert.equal([...PHP.matchAll(/'\/product-master\//g)].length, ROUTES.length)
})

test('the signature of a paged route binds the page that is read, and of the product route its id', () => {
  const sign = (ts: number, path: string) => createHmac('sha256', SECRET).update(`${ts}\nGET\n${path}\n${NONCE}`).digest('hex')
  const verify = (route: string, params: Record<string, string>, signature: string, ts: number) => php(`
const OTI_FX_SECRET_OPT = 'secret';
${/^const OTI_CART_REFERENCE_WINDOW\s*= .*;$/m.exec(PHP)![0]}
function get_option($k, $d = false) { return $k === 'secret' ? '${SECRET}' : $d; }
class WP_Error { public $code; function __construct($code, $message = '', $data = []) { $this->code = $code; } }
class WP_REST_Request { function get_method() { return 'GET'; } function get_route() { return ${JSON.stringify(route)}; }
  function get_header($n) { return ['x-oti-signature' => '${signature}', 'x-oti-timestamp' => '${ts}', 'x-oti-nonce' => '${NONCE}'][$n] ?? null; }
  function get_param($n) { return json_decode(${JSON.stringify(JSON.stringify(params))}, true)[$n] ?? null; } }
function oti_claim_nonce($scope, $nonce, $window) { return true; }
${phpFunction('oti_verify_cart_reference_signature')}
$a = oti_verify_cart_reference_signature(new WP_REST_Request());
echo json_encode(['result' => $a === true ? 'ok' : $a->code]);`).result
  const ts = Math.floor(Date.now() / 1000)
  for (const name of ['translation-groups', 'terms']) {
    const route = `/oti/v1/product-master/${name}`
    assert.equal(verify(route, { page: '2' }, sign(ts, `/wp-json${route}?page=2`), ts), 'ok', name)
    assert.equal(verify(route, { page: '3' }, sign(ts, `/wp-json${route}?page=2`), ts), 'oti_cart_bad_sig', name)
    assert.equal(verify(route, { page: '2' }, sign(ts, `/wp-json${route}`), ts), 'oti_cart_bad_sig', `${name}: signed without the page`)
  }
  const product = '/oti/v1/product-master/product/12'
  assert.equal(verify(product, {}, sign(ts, `/wp-json${product}`), ts), 'ok')
  assert.equal(verify('/oti/v1/product-master/product/13', {}, sign(ts, `/wp-json${product}`), ts), 'oti_cart_bad_sig')
})

test('no handler writes anything, and none reads an order, customer or user', () => {
  const code = MODULE.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  for (const forbidden of [
    'update_option', 'add_option', 'delete_option', 'set_transient', 'update_post_meta', 'add_post_meta', 'delete_post_meta', 'update_term_meta', 'update_meta', 'update_user',
    'wp_insert', 'wp_update', 'wp_delete', 'wp_set', '->insert(', '->update(', '->delete(', '->query(', '->save(',
    // These store transients while they read.
    'wc_get_product', 'wc_get_attribute', 'wc_get_product_terms', 'get_terms(',
    // Nothing about people or orders.
    '->users', '->usermeta', 'wc_get_order', 'get_userdata', 'get_user', 'wc_order', 'shop_order', '_billing', '_shipping',
  ]) assert.ok(!code.includes(forbidden), forbidden)
  for (const query of code.matchAll(/"(SELECT [^"]*)"/g)) assert.match(query[1]!, /FROM \{\$wpdb->(posts|postmeta|terms|term_taxonomy|term_relationships|termmeta|prefix\}woocommerce_attribute_taxonomies)\}?/)
})

test('running the handlers calls nothing that writes and sends nothing but SELECT', () => {
  const runs = [
    call(groupShop, 'oti_handle_pm_translation_groups', { page: '1' }),
    call(productShop, 'oti_handle_pm_product', { id: '10' }, { translator: TRANSLATOR(true, 'h1') }),
    call(productShop, 'oti_handle_pm_product', { id: '21' }),
    call(termShop, 'oti_handle_pm_terms', { page: '1' }, { shortcodes: ['video'] }),
  ]
  for (const run of runs) {
    assert.equal(run.code, 200)
    assert.deepEqual(run.writes, [])
    assert.ok(run.queries.length > 0 && run.queries.every((query) => query.startsWith('SELECT ')), run.queries.join('\n'))
  }
})

test('one product reads the languages and translation groups of its own group, not of the whole shop', () => {
  const run = call(productShop, 'oti_handle_pm_product', { id: '10' })
  const all = run.queries.filter((query) => /tt\.taxonomy = '(language|term_language|post_translations)'/.test(query))
  assert.ok(all.length >= 2, 'PRECONDITION: the language and group reads ran')
  for (const query of all) assert.match(query, /object_id (IN \(|= )/)
})

test("a variation's choice is the term of its own language where one slug stands in several", () => {
  const shop: Shop = {
    ...productShop,
    // A German term with the slug of the English one, and the lower id.
    terms: [...productShop.terms!, [39, 'pa_colour', 'blue', 'Blau']],
    filed: [...productShop.filed!, [39, TERM_LANG.de], [40, TERM_LANG.en], [21, LANG.en]],
  }
  const chosen = (s: Shop) => call(s, 'oti_handle_pm_product', { id: '21' }).data!.product.variation_values[0].term_id
  assert.equal(chosen(shop), '40')
  // No term in the variation's language: the oldest.
  assert.equal(chosen({ ...shop, filed: [...productShop.filed!, [39, TERM_LANG.de], [40, TERM_LANG.fr], [21, LANG.en]] }), '39')
})

// --- translation groups ---

const groupShop: Shop = {
  posts: [
    [10, 'product', 'publish', 0, 'en'], [11, 'product', 'publish', 0, 'de'], [12, 'product', 'draft', 0, 'fr'], [13, 'product', 'publish', 0, 'es'],
    [14, 'product', 'publish', 0, 'lonely de'], [15, 'product', 'trash', 0, 'gone'], [16, 'product_variation', 'publish', 10, 'variation'], [17, 'post', 'publish', 0, 'blog'], [18, 'product', 'publish', 0, 'no language'],
  ],
  terms: [...LANGUAGES, [50, 'post_translations', 'pll_a', 'a', { description: phpMap({ en: 10, de: 11, fr: 12, es: 13 }) }]],
  filed: [[10, LANG.en], [11, LANG.de], [12, LANG.fr], [13, LANG.es], [14, LANG.de], [15, LANG.en], [10, 50], [11, 50], [12, 50], [13, 50]],
}

test('translation-groups returns every product once, in its group, as ids and language codes only', () => {
  const out = call(groupShop, 'oti_handle_pm_translation_groups', { page: '1' })
  assert.equal(out.code, 200, JSON.stringify(out))
  assert.deepEqual(out.data, {
    ok: true, default_language: 'en', page: 1, pages: 1, total: 3,
    groups: [
      { members: [{ id: '10', locale: 'en' }, { id: '11', locale: 'de' }, { id: '12', locale: 'fr' }, { id: '13', locale: 'es' }] },
      { members: [{ id: '14', locale: 'de' }] },
      { members: [{ id: '18', locale: null }] },
    ],
  })
})

test('translation-groups pages by 100, and refuses a page that is not a number', () => {
  const posts: NonNullable<Shop['posts']> = Array.from({ length: 205 }, (_, i) => [100 + i, 'product', 'publish', 0, 'x'])
  const shop: Shop = { posts, terms: LANGUAGES }
  const second = call(shop, 'oti_handle_pm_translation_groups', { page: '2' })
  assert.deepEqual([second.data!.page, second.data!.pages, second.data!.total, second.data!.groups.length, second.data!.groups[0].members[0].id], [2, 3, 205, 100, '200'])
  assert.equal(call(shop, 'oti_handle_pm_translation_groups', { page: '3' }).data!.groups.length, 5)
  for (const page of ['0', '-1', '1.5', 'x', '', '1234567']) assert.equal(call({}, 'oti_handle_pm_translation_groups', { page }).code, 'oti_pm_bad_page', page)
})

test('a read that fails is an error, never a shorter list', () => {
  for (const fail of ['FROM wp_posts', "= 'language'", "= 'post_translations'"]) {
    assert.equal(call(groupShop, 'oti_handle_pm_translation_groups', { page: '1' }, { fail }).code, 'oti_pm_groups_unreadable', fail)
  }
  // A group row that cannot be decoded.
  const broken: Shop = { ...groupShop, terms: [...LANGUAGES, [50, 'post_translations', 'pll_a', 'a', { description: 'nonsense' }]] }
  assert.equal(call(broken, 'oti_handle_pm_translation_groups', { page: '1' }).code, 'oti_pm_groups_unreadable')
})

// --- one product ---

const attributesMeta = (rows: { key: string; name: string; value?: string; position: number; variation?: boolean; visible?: boolean; taxonomy?: boolean }[]) => {
  const s = (v: string) => `s:${Buffer.byteLength(v)}:"${v}";`
  return `a:${rows.length}:{${rows.map((r) => `${s(r.key)}a:6:{${s('name')}${s(r.name)}${s('value')}${s(r.value ?? '')}${s('position')}i:${r.position};${s('is_visible')}i:${r.visible === false ? 0 : 1};${s('is_variation')}i:${r.variation ? 1 : 0};${s('is_taxonomy')}i:${r.taxonomy ? 1 : 0};}`).join('')}}`
}

const productShop: Shop = {
  posts: [
    [10, 'product', 'publish', 0, 'Widget', { name: 'widget', excerpt: '<p>short</p>', content: '<p>long [sc]</p>', menuOrder: 3 }],
    [11, 'product', 'publish', 0, 'Dingsda'],
    [21, 'product_variation', 'private', 10, 'Widget - Blue', { menuOrder: 2 }], [22, 'product_variation', 'publish', 10, 'Widget - Red', { menuOrder: 1 }], [23, 'product_variation', 'trash', 10, 'gone'],
  ],
  meta: [
    [10, '_sku', 'W-1'], [10, '_global_unique_id', '5012345678900'], [10, '_thumbnail_id', '900'], [10, '_product_image_gallery', '901,900,999'], [900, '_wp_attachment_image_alt', 'Front'],
    [10, '_product_attributes', attributesMeta([
      { key: 'pa_colour', name: 'pa_colour', position: 1, taxonomy: true, variation: true },
      { key: 'thread', name: 'Thread', value: 'M3 | M4 |  ', position: 0, visible: false },
    ])],
    [10, '_yoast_wpseo_metadesc', 'desc'], [10, '_yoast_wpseo_focuskw', 'widget'], [10, '_yoast_wpseo_meta-robots-noindex', '1'], [10, '_yoast_wpseo_canonical', 'https://shop.example/w'],
    [10, '_yoast_wpseo_primary_product_cat', '31'], [10, '_yoast_wpseo_primary_pwb-brand', '999'], [10, 'commercekit_attribute_swatches', 'a:1:{s:9:"pa_colour";a:1:{i:41;a:1:{s:3:"clr";s:7:"#ff0000";}}}'],
    // Things that must not leave the shop.
    [10, '_billing_email', 'someone@example.test'], [10, '_price', '9.99'], [10, '_stock', '4'], [10, 'secret_option', 'x'],
    [21, '_sku', 'W-1-B'], [21, 'attribute_pa_colour', 'blue'], [21, 'attribute_thread', ''], [21, '_variation_description', 'only blue'], [21, '_thumbnail_id', '902'],
  ],
  terms: [
    ...LANGUAGES,
    [30, 'product_cat', 'parts', 'Parts'], [31, 'product_cat', 'tools', 'Tools'], [35, 'pwb-brand', 'acme', 'Acme'], [36, 'product_tag', 'new', 'New'],
    [40, 'pa_colour', 'blue', 'Blue'], [41, 'pa_colour', 'red', 'Red'], [42, 'pa_colour', 'green', 'Green'],
    [50, 'product_type', 'variable', 'variable'], [51, 'product_visibility', 'exclude-from-catalog', 'exclude-from-catalog'], [52, 'product_visibility', 'exclude-from-search', 'exclude-from-search'],
    [60, 'post_translations', 'pll_a', 'a', { description: phpMap({ en: 10, de: 11 }) }],
  ],
  filed: [[10, LANG.en], [11, LANG.de], [10, 60], [11, 60], [10, 30], [10, 31], [10, 35], [10, 36], [10, 40], [10, 41], [10, 50], [10, 51], [10, 52]],
  termMeta: [[41, 'order', '1'], [40, 'order_pa_colour', '2']],
  attributes: [['colour', 'Colour', 'select', 'menu_order']],
}

test('the product route gives the product as the shop stores it, and nothing of an order, a person, a price or the stock', () => {
  const out = call(productShop, 'oti_handle_pm_product', { id: '10' })
  assert.equal(out.code, 200, JSON.stringify(out))
  assert.deepEqual(out.data!.product, {
    id: '10', locale: 'en', type: 'variable', parent_id: null, status: 'publish', password_protected: false, visibility: 'hidden', menu_order: 3, sku: 'W-1', gtin: '5012345678900',
    name: 'Widget', slug: 'widget', short_description: '<p>short</p>', description: '<p>long [sc]</p>',
    images: [{ id: '900', url: 'https://shop.example/u/900.jpg', alt: 'Front' }, { id: '901', url: 'https://shop.example/u/901.jpg', alt: null }, { id: '999', url: null, alt: null }],
    category_ids: ['30', '31'], primary_category_id: '31', brand_ids: ['35'], primary_brand_id: null, tag_ids: ['36'],
    attributes: [
      { key: 'thread', taxonomy: null, name: 'Thread', term_ids: [], values: ['M3', 'M4'], position: 0, visible: false, variation: false },
      { key: 'pa_colour', taxonomy: 'pa_colour', name: 'pa_colour', term_ids: ['41', '40'], values: [], position: 1, visible: true, variation: true },
    ],
    variation_values: [], variation_ids: ['22', '21'],
    swatches: { pa_colour: { 41: { clr: '#ff0000' } } },
    seo: { title: null, description: 'desc', focus_keyphrase: 'widget', noindex: true, canonical: 'https://shop.example/w' },
    machine: null, modified_gmt: '2026-01-02T03:04:05Z',
  })
  const text = JSON.stringify(out.data)
  for (const secret of ['someone@example.test', '9.99', 'secret_option']) assert.ok(!text.includes(secret), secret)
})

test('a variation gives its parent, its own description and what it chose', () => {
  const out = call(productShop, 'oti_handle_pm_product', { id: '21' })
  const product = out.data!.product
  assert.deepEqual([product.type, product.parent_id, product.status, product.sku, product.description, product.variation_ids], ['variation', '10', 'private', 'W-1-B', 'only blue', []])
  assert.deepEqual(product.variation_values, [{ key: 'pa_colour', taxonomy: 'pa_colour', term_id: '40', value: 'blue' }, { key: 'thread', taxonomy: null, term_id: null, value: '' }])
})

test('an unknown, trashed or other kind of post answers that there is no product, not as a missing route', () => {
  for (const id of ['999', '23', '900']) {
    const out = call(productShop, 'oti_handle_pm_product', { id })
    assert.deepEqual([out.code, out.data], [200, { ok: true, product: null }], id)
  }
})

test('attributes that cannot be decoded fail the read of that product', () => {
  const shop: Shop = { ...productShop, meta: [[10, '_product_attributes', 'O:8:"stdClass":0:{}']] }
  assert.equal(call(shop, 'oti_handle_pm_product', { id: '10' }).code, 'oti_pm_product_unreadable')
  for (const fail of ['FROM wp_postmeta', 'wp_term_relationships tr INNER', 'woocommerce_attribute_taxonomies']) {
    assert.equal(call(productShop, 'oti_handle_pm_product', { id: '10' }, { fail }).code, 'oti_pm_product_unreadable', fail)
  }
})

/** The translation pipeline's class as far as the route uses it, under its name; its constructor must not run. */
const TRANSLATOR = (untouched: boolean, hash: string | null) => `class StubTranslator {
  public function __construct($a, $b) { throw new Exception('constructed'); }
  public function sourceHash(int $id): ?string { return $id === 10 ? ${hash === null ? 'null' : `'${hash}'`} : 'other source'; }
  public function isUntouched(int $id): bool { return ${untouched ? '$id === 11' : 'false'}; } }
class_alias('StubTranslator', 'Wpch\\PostTranslator');`

test('for a translated copy: whether it still holds the machine text, and whether that is made from the English of now', () => {
  const shop: Shop = { ...productShop, meta: [...productShop.meta!, [11, '_wpch_src_hash', 'h1']] }
  const machine = (translator: string, id = '11') => call(shop, 'oti_handle_pm_product', { id }, { translator }).data!.product.machine
  assert.deepEqual(machine(TRANSLATOR(true, 'h1')), { untouched: true, source_current: true })
  assert.deepEqual(machine(TRANSLATOR(false, 'h2')), { untouched: false, source_current: false })
  assert.deepEqual(machine(TRANSLATOR(true, null)), { untouched: true, source_current: false })
  // The English copy has no source, and without the translation plugin nothing can be said.
  assert.equal(machine(TRANSLATOR(true, 'h1'), '10'), null)
  assert.equal(machine(''), null)
  // Without the hash of the English it was made from, it is not current.
  assert.deepEqual(call(productShop, 'oti_handle_pm_product', { id: '11' }, { translator: TRANSLATOR(true, 'h1') }).data!.product.machine, { untouched: true, source_current: false })
})

// --- terms ---

const termShop: Shop = {
  terms: [
    ...LANGUAGES,
    [30, 'product_cat', 'parts', 'Parts', { description: '<p>d</p>' }], [31, 'product_cat', 'teile', 'Teile'], [32, 'product_cat', 'screws', 'Screws', { parent: 30 }],
    [35, 'pwb-brand', 'acme', 'Acme'], [36, 'product_tag', 'new', 'New'], [40, 'pa_colour', 'red', 'Red'], [45, 'nav_menu', 'menu', 'Menu'], [46, 'product_shipping_class', 'big', 'Big'],
    [60, 'term_translations', 'pll_t', 't', { description: phpMap({ en: 30, de: 31 }) }],
  ],
  filed: [[30, TERM_LANG.en], [31, TERM_LANG.de], [30, 60], [31, 60]],
  termMeta: [[40, 'order_pa_colour', '7'], [40, 'product_attribute_color', '#f00'], [40, 'commercekit_swatch', 'a:1:{s:3:"clr";s:4:"#f00";}'], [40, 'other_key', 'no']],
  attributes: [['colour', 'Colour', 'select', 'menu_order']],
}

test('terms gives the product taxonomies with language, group, order, swatch and search fields, and on page 1 the attributes and shortcodes', () => {
  const out = call(termShop, 'oti_handle_pm_terms', { page: '1' }, { shortcodes: ['video', 'embed'], yoast: { product_cat: { 30: { wpseo_title: 'T', wpseo_noindex: 'noindex' } } } })
  assert.equal(out.code, 200, JSON.stringify(out))
  const data = out.data!
  assert.deepEqual([data.page, data.pages, data.total, data.default_language], [1, 1, 6, 'en'])
  assert.deepEqual(data.attributes, [{ taxonomy: 'pa_colour', label: 'Colour', type: 'select', order_by: 'menu_order' }])
  assert.deepEqual(data.shortcodes, ['embed', 'video'])
  const byId = Object.fromEntries((data.terms as { id: string }[]).map((term) => [term.id, term]))
  assert.deepEqual(Object.keys(byId), ['30', '31', '32', '35', '36', '40'])
  const seo = { title: null, description: null, focus_keyphrase: null, noindex: false, canonical: null }
  assert.deepEqual(byId['30'], { id: '30', taxonomy: 'product_cat', locale: 'en', group: '30', parent_id: null, slug: 'parts', name: 'Parts', description: '<p>d</p>', order: null, swatch: null, seo: { ...seo, title: 'T', noindex: true } })
  assert.deepEqual(byId['31'], { ...byId['31'], locale: 'de', group: '30' })
  assert.deepEqual(byId['32'], { ...byId['32'], locale: null, group: null, parent_id: '30' })
  assert.deepEqual(byId['40'], { id: '40', taxonomy: 'pa_colour', locale: null, group: null, parent_id: null, slug: 'red', name: 'Red', description: '', order: 7, swatch: { product_attribute_color: '#f00', commercekit_swatch: { clr: '#f00' } }, seo })
})

test('terms pages by 200; later pages carry no attribute list; a failed read is an error', () => {
  const terms: NonNullable<Shop['terms']> = Array.from({ length: 201 }, (_, i) => [1000 + i, 'product_tag', `t${i}`, `T${i}`])
  const second = call({ terms }, 'oti_handle_pm_terms', { page: '2' })
  assert.deepEqual([second.data!.pages, second.data!.total, second.data!.terms.length, second.data!.attributes, second.data!.shortcodes], [2, 201, 1, undefined, undefined])
  assert.equal(call({}, 'oti_handle_pm_terms', { page: 'no' }).code, 'oti_pm_bad_page')
  for (const fail of ['tt.taxonomy IN', "= 'term_language'", "= 'term_translations'", 'FROM wp_termmeta', 'woocommerce_attribute_taxonomies']) {
    assert.equal(call(termShop, 'oti_handle_pm_terms', { page: '1' }, { fail }).code, 'oti_pm_terms_unreadable', fail)
  }
})

test('the IMS reads what the plugin sends', async () => {
  const answers = {
    'translation-groups': call(groupShop, 'oti_handle_pm_translation_groups', { page: '1' }).data!,
    product: call(productShop, 'oti_handle_pm_product', { id: '10' }, { translator: TRANSLATOR(true, 'h1') }).data!,
    terms: call(termShop, 'oti_handle_pm_terms', { page: '1' }, { shortcodes: ['video'], yoast: { product_cat: { 30: { wpseo_title: 'T' } } } }).data!,
  }
  const port = productMasterReadPort(async (request) => ({ ok: true, value: answers[request.route] }))
  const [groups, product, terms] = [await port.translationGroups(1), await port.product('10'), await port.terms(1)]
  assert.ok(groups.ok && product.ok && terms.ok, JSON.stringify([groups, product, terms]))
  assert.deepEqual(groups.value.refused, [{ externalId: '18', why: 'product 18 has no shop language' }])
  assert.deepEqual([terms.value.refused, terms.value.terms.length], [[], 6])
  assert.deepEqual(product.value.variationExternalIds, ['22', '21'])
})
