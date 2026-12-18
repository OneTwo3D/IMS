import assert from 'node:assert/strict'
import test from 'node:test'
import { validateSkuExclusionsText } from '../../lib/first-load/qoblex-api/cli.ts'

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
