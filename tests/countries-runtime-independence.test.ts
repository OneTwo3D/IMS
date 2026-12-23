import assert from 'node:assert/strict'
import test from 'node:test'

// The country list is rendered by the server and again by the browser during hydration. The two have different ICU data,
// so the names must not come from Intl.DisplayNames.
test('country names do not come from the runtime ICU data', async () => {
  const original = Intl.DisplayNames
  Object.defineProperty(Intl, 'DisplayNames', {
    configurable: true,
    writable: true,
    value: class {
      of(code: string) {
        return `runtime ${code}`
      }
    },
  })
  try {
    const { COUNTRY_LIST } = await import('@/lib/countries')
    assert.deepEqual(
      COUNTRY_LIST.filter((country) => country.name.startsWith('runtime ') || country.name === country.code),
      [],
    )
    assert.equal(COUNTRY_LIST.find((country) => country.code === 'FK')?.name, 'Falkland Islands')
  } finally {
    Object.defineProperty(Intl, 'DisplayNames', { configurable: true, writable: true, value: original })
  }
})
