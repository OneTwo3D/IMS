import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** fetchWcStoreTaxRates never rejects: a wcFetch that throws (timeout, network, missing credentials) comes back as the error-shaped result without the failure's detail. */
const state = { mode: 'throw' as 'throw' | 'ok' }

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (_path: string, params: Record<string, string>) => {
      if (state.mode === 'throw') throw new Error('credentials for https://shop.example.test: ck_secret')
      return { data: params.page === '1' ? [{ id: 5, country: 'GB', rate: '20.0000', name: 'VAT', class: '' }] : [], error: null }
    },
  },
})

test('a throwing store read resolves to an error result with fixed text and no credential detail', async () => {
  const { fetchWcStoreTaxRates, WC_TAX_RATE_READ_FAILED } = await import('@/lib/connectors/woocommerce/tax-rate-list')
  state.mode = 'throw'
  const r = await fetchWcStoreTaxRates()
  assert.deepEqual(r.rates, [])
  assert.equal(r.error, WC_TAX_RATE_READ_FAILED)
  assert.doesNotMatch(r.error!, /ck_secret|shop\.example/)
})

test('a working store read is unchanged', async () => {
  const { fetchWcStoreTaxRates } = await import('@/lib/connectors/woocommerce/tax-rate-list')
  state.mode = 'ok'
  const r = await fetchWcStoreTaxRates()
  assert.equal(r.error, null)
  assert.equal(r.rates.length, 1)
  assert.equal(r.rates[0]!.externalTaxRateId, '5')
})
