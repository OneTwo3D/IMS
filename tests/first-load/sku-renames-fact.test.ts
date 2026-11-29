import assert from 'node:assert/strict'
import test from 'node:test'
import { SKU_RENAMES_SHA256_FACT, skuRenamesDigestOf } from '../../lib/first-load/sku-renames-fact.ts'

const input = (dataset: string, sha256: string) => ({ dataset, file: `${dataset}.csv`, sha256, bytes: 1, hadBom: false, blankRows: 0, recordsRead: 1, rowsSkipped: 0, parts: [{ file: `${dataset}.csv`, sha256, bytes: 1 }], unmappedHeaders: [] })
const HEX = 'a'.repeat(64)

// [mutation: the digest of another input is taken, or a run without the list records one]
test('the sku-renames digest recorded at apply is the prepared report\'s own sku-renames input, null for a run without the list', () => {
  assert.equal(SKU_RENAMES_SHA256_FACT, 'skuRenamesSha256')
  assert.equal(skuRenamesDigestOf({ inputs: [input('products', 'b'.repeat(64)), input('sku-renames', HEX)] }), HEX)
  assert.equal(skuRenamesDigestOf({ inputs: [input('products', 'b'.repeat(64))] }), null)
  assert.equal(skuRenamesDigestOf({ inputs: undefined }), null)
  assert.equal(skuRenamesDigestOf({ inputs: [input('sku-renames', 'not-a-digest')] }), null, 'a malformed digest is never recorded')
})
