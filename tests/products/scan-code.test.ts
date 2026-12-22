import assert from 'node:assert/strict'
import test from 'node:test'
import { barcodeVariants, gtinCheck, normaliseScan } from '@/lib/products/scan-code'

test('a scan is trimmed and stripped of control characters', () => {
  assert.equal(normaliseScan(' 5012345678900\r\n'), '5012345678900')
  assert.equal(normaliseScan('\u001dABC-1\t'), 'ABC-1')
})

test('UPC-A and its EAN-13 form are one barcode', () => {
  assert.deepEqual(barcodeVariants('036000291452'), ['036000291452', '0036000291452'])
  assert.deepEqual(barcodeVariants('0036000291452'), ['0036000291452', '036000291452'])
  assert.deepEqual(barcodeVariants('ABC-1'), ['ABC-1'])
  assert.deepEqual(barcodeVariants('5012345678900'), ['5012345678900'])
})

test('GTIN check digit', () => {
  assert.equal(gtinCheck('5012345678900'), 'valid')
  assert.equal(gtinCheck('5012345678901'), 'invalid')
  assert.equal(gtinCheck('036000291452'), 'valid')
  assert.equal(gtinCheck('96385074'), 'valid')
  assert.equal(gtinCheck('ABC-1'), 'not-gtin')
  assert.equal(gtinCheck('12345'), 'not-gtin')
})
