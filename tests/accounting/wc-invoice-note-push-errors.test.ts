import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** o3d-jamtf: a returned wcPost/wcPut error (HTTP failure or hold refusal) must fail the push, never read as success. */
let postResult: { data: unknown; error?: string; held?: true } = { data: { id: 7 } }
let putResult: { data: unknown; error?: string; held?: true } = { data: {} }
const logged: string[] = []
const markers: unknown[] = []
let posts = 0
/** null: the header arrives (one page). Otherwise the pages a store that sends no X-WP-TotalPages header answers with. */
let headerlessPages: ((page: number) => unknown[]) | null = null
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    // As the real wcFetch answers for an absent header: totalPages defaults to 1, and totalPagesPresent says it was not sent.
    wcFetch: async (_path: string, params: Record<string, string>) => headerlessPages
      ? { data: headerlessPages(Number(params.page)), totalPages: 1, totalPagesPresent: false }
      : { data: [], totalPages: 1, totalPagesPresent: true },
    wcPost: async () => { posts += 1; return postResult },
    wcPut: async () => putResult,
  },
})
mock.module('@/lib/connectors/woocommerce/sync/invoice-note-switch', {
  namedExports: { isInvoiceNoteEnabled: async () => true, WC_INVOICE_NOTE_ENABLED_SETTING: 'wc_invoice_note_enabled' },
})
mock.module('@/lib/accounting', { namedExports: { getAccountingSettings: async () => ({ invoiceUrlTemplate: 'https://x.test/{id}' }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (a: { action: string }) => { logged.push(a.action) } } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: {
        findUnique: async () => ({
          orderNumber: 'S1', externalOrderNumber: '1', accountingInvoiceId: 'INV1', invoiceStorePublication: null,
          shoppingLinks: [{ externalOrderId: '55', externalOrderNumber: '1' }],
        }),
      },
      invoiceStorePublication: { upsert: async (a: unknown) => { markers.push(a) } },
    },
  },
})

async function run() {
  logged.length = 0; markers.length = 0; posts = 0
  const { pushInvoiceNoteToWc } = await import('@/lib/connectors/woocommerce/sync/invoice-note')
  return pushInvoiceNoteToWc('o1')
}

test('success: note and meta accepted -> success, marker saved', async () => {
  postResult = { data: { id: 7 } }; putResult = { data: {} }
  const r = await run()
  assert.deepEqual(r, { success: true })
  assert.equal(markers.length, 1)
})

test('HTTP error on the note POST -> failure, no marker, operator warning', async () => {
  postResult = { data: null, error: 'WooCommerce API error 500' }; putResult = { data: {} }
  const r = await run()
  assert.equal(r.success, false)
  assert.match(r.error ?? '', /500/)
  assert.equal(markers.length, 0)
  assert.ok(logged.includes('wc_invoice_note_failed'))
})

test('HTTP error on the meta PUT -> failure and operator warning', async () => {
  postResult = { data: { id: 7 } }; putResult = { data: null, error: 'WooCommerce API error 403' }
  const r = await run()
  assert.equal(r.success, false)
  assert.match(r.error ?? '', /403/)
  assert.ok(logged.includes('wc_order_meta_failed'))
})

test('hold refusal on both -> failure, no marker', async () => {
  postResult = { data: null, error: 'held', held: true }; putResult = { data: null, error: 'held', held: true }
  const r = await run()
  assert.equal(r.success, false)
  assert.equal(markers.length, 0)
})

const ours = { id: 999, note: 'Accounting invoice: <a href="https://x.test/INV1">View Invoice</a>', customer_note: false }
const filler = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: from + i, note: `filler ${from + i}`, customer_note: false }))

test('no page-count header: a note beyond page one is found and adopted, not posted again', async () => {
  postResult = { data: { id: 7 } }; putResult = { data: {} }
  // A store (or proxy) that pages but sends no header, capping pages below the size asked for.
  const all = [...filler(1, 25), ours]
  headerlessPages = (page) => all.slice((page - 1) * 10, page * 10)
  const r = await run()
  headerlessPages = null
  assert.deepEqual(r, { success: true })
  assert.equal(posts, 0)
  assert.equal(markers.length, 1)
})

test('no page-count header: an empty page, or the same notes again, ends the read and the note is posted once', async () => {
  postResult = { data: { id: 7 } }; putResult = { data: {} }
  const paged = filler(1, 3)
  for (const pages of [(page: number) => (page === 1 ? paged : []), () => filler(1, 150), () => []]) {
    headerlessPages = pages
    const r = await run()
    headerlessPages = null
    assert.deepEqual(r, { success: true })
    assert.equal(posts, 1)
  }
})

test('no page-count header: a read that never ends posts nothing', async () => {
  postResult = { data: { id: 7 } }; putResult = { data: {} }
  headerlessPages = (page) => filler(page * 1000, 100)
  const r = await run()
  headerlessPages = null
  assert.equal(r.success, false)
  assert.match(r.error ?? '', /more than 20 pages/)
  assert.equal(posts, 0)
})
