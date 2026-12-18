import assert from 'node:assert/strict'
import test from 'node:test'
import { validateSkuExclusionsText } from '../../lib/first-load/qoblex-api/cli.ts'
import { ingestDataset } from '../../lib/first-load/ingest.ts'

// [mutation: the header order fixed to sku,reason / the reason not NFC-normalised before the conflict check]
test('the snapshot exclusion validator accepts either column order', () => {
  validateSkuExclusionsText('sku,reason\nAAA-1,discontinued\n', 'f')
  validateSkuExclusionsText('reason,sku\ndiscontinued,AAA-1\n', 'f')
  assert.throws(() => validateSkuExclusionsText('sku,why\nAAA-1,x\n', 'f'), /header sku,reason/)
  assert.throws(() => validateSkuExclusionsText('sku,sku\nAAA-1,AAA-1\n', 'f'), /header sku,reason/)
})

test('the snapshot exclusion validator reads reasons as prepare does: NFC-normalised, so two spellings of one reason are not a conflict', () => {
  const composed = 'café'
  const decomposed = 'café'
  validateSkuExclusionsText(`sku,reason\nAAA-1,${composed}\nAAA-1,${decomposed}\n`, 'f')
  assert.throws(() => validateSkuExclusionsText('sku,reason\nAAA-1,one\nAAA-1,two\n', 'f'), /different reasons/)
})

// The validator and prepare's reader (ingestDataset, the canonical file path) must agree on every header, so a file accepted at snapshot time is never refused by prepare, nor the reverse.
test('the snapshot exclusion validator and prepare accept and refuse the same headers', () => {
  const accepts = (check: () => void): boolean => { try { check(); return true } catch { return false } }
  const headers = ['sku,reason', 'reason,sku', ' sku , reason ', 'SKU,reason', 'sku,why', 'sku,sku', 'sku', 'sku,reason,extra', 'ｓｋｕ,reason', 'sku,reasoń']
  for (const header of headers) {
    const cells = header.split(',')
    const body = cells.map((cell) => (cell.trim() === 'reason' ? 'discontinued' : 'AAA-1')).join(',')
    const text = `${header}\n${body}\n`
    const validator = accepts(() => validateSkuExclusionsText(text, 'f'))
    const prepare = accepts(() => ingestDataset('sku-exclusions', new TextEncoder().encode(text), 'f', null))
    assert.equal(validator, prepare, `header ${JSON.stringify(header)}: validator ${validator}, prepare ${prepare}`)
  }
})
