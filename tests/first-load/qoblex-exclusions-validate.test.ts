import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readImsFile, validateSkuExclusionsText } from '../../lib/first-load/qoblex-api/cli.ts'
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

// [mutation: readImsFile decodes the exclusion list non-fatally]
test('the snapshot reads the exclusion list as strictly as prepare: invalid UTF-8 is refused, valid text passes', () => {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'excl-'))
  const bad = path.join(dir, 'bad.csv')
  writeFileSync(bad, Buffer.concat([Buffer.from('sku,reason\nAAA-1,caf'), Buffer.from([0xe9]), Buffer.from('\n')]))
  try {
  assert.throws(() => readImsFile(bad, 'sku-exclusions'), /not valid UTF-8/)
  const good = path.join(dir, 'good.csv')
  writeFileSync(good, 'sku,reason\nAAA-1,café\n')
  assert.equal(readImsFile(good, 'sku-exclusions').text, 'sku,reason\nAAA-1,café\n')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// [mutation: readImsFile decodes the tax-rate, FX-rate and non-stock files non-fatally again]
test('the snapshot reads the tax-rate, FX-rate and non-stock files as strictly as prepare: invalid UTF-8 is refused', () => {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'imsfile-'))
  try {
    for (const dataset of ['ims-tax-rates', 'ims-fx-rates', 'non-stock-skus'] as const) {
      const bad = path.join(dir, `${dataset}.csv`)
      writeFileSync(bad, Buffer.concat([Buffer.from('a,b\nx,caf'), Buffer.from([0xe9]), Buffer.from('\n')]))
      assert.throws(() => readImsFile(bad, dataset), /not valid UTF-8/, dataset)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// [mutation: readImsFile decodes without ignoreBOM: true (the BOM is silently dropped, as prepare does not)]
test('the snapshot decodes an exclusion list with a UTF-8 BOM exactly as prepare does (the BOM is kept), and validator and prepare agree on it', () => {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'excl-'))
  try {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('sku,reason\nAAA-1,discontinued\n')])
    const file = path.join(dir, 'bom.csv')
    writeFileSync(file, bytes)
    const text = readImsFile(file, 'sku-exclusions').text
    assert.equal(text, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
    assert.equal(text.charCodeAt(0), 0xfeff, 'the BOM is kept, so the snapshot copy and prepare read the same text')
    const accepts = (check: () => void): boolean => { try { check(); return true } catch { return false } }
    assert.equal(accepts(() => validateSkuExclusionsText(text, 'f')), accepts(() => ingestDataset('sku-exclusions', bytes, 'f', null)))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
