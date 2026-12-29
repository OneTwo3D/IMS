import assert from 'node:assert/strict'
import test from 'node:test'

import { attributesFromOptions, codeOf } from '@/lib/domain/product-master/import/options'

const option = (name: string, values: string, sortOrder = 0) => ({ name, values, sortOrder })
const variant = (sku: string, name: string) => ({ sku, name })

function mapped(result: ReturnType<typeof attributesFromOptions>) {
  assert.equal(result.ok, true, result.ok ? '' : result.why)
  return result as Extract<typeof result, { ok: true }>
}

test('options become list attributes in their order, and variants read from their names', () => {
  const result = mapped(attributesFromOptions('PLA', [option('Diameter', '1.75 mm, 2.85 mm', 1), option('Colour', 'Red,Matte Black,red', 0)], [
    variant('S1', 'PLA - Red 1.75 mm'),
    variant('S2', 'PLA — Matte Black / 2.85 mm'),
    variant('S3', 'PLA sample box'),
  ]))
  assert.deepEqual(result.attributes, [
    { code: 'colour', label: 'Colour', position: 0, values: [{ code: 'red', label: 'Red', position: 0 }, { code: 'matte-black', label: 'Matte Black', position: 1 }] },
    { code: 'diameter', label: 'Diameter', position: 1, values: [{ code: '1-75-mm', label: '1.75 mm', position: 0 }, { code: '2-85-mm', label: '2.85 mm', position: 1 }] },
  ])
  assert.deepEqual(result.variants, [
    { sku: 'S1', values: [{ attribute: 'colour', value: 'red' }, { attribute: 'diameter', value: '1-75-mm' }] },
    { sku: 'S2', values: [{ attribute: 'colour', value: 'matte-black' }, { attribute: 'diameter', value: '2-85-mm' }] },
    { sku: 'S3', values: null },
  ])
})

test('a name that reads as two combinations is given no values', () => {
  const result = mapped(attributesFromOptions('Filament', [option('Type', 'PLA,PLA Matte'), option('Colour', 'Matte Black,Black', 1)], [variant('S1', 'Filament PLA Matte Black')]))
  assert.deepEqual(result.variants, [{ sku: 'S1', values: null }])
})

test('options that cannot keep every value apart are refused by name', () => {
  for (const [options, word] of [
    [[option('Material', 'PLA,PLA!')], 'PLA!'],
    [[option('Colour', 'x'), option('Size', 'S', 1), option('size', 'M', 2)], 'size:'],
    [[option('Size', ' , ')], 'Size'],
    [[option('Size', 'S'), option('size!', 'M', 1)], 'size!'],
    [[option('Grade', '★')], '★'],
    [[option('A', 'x'), option('B', 'x'), option('C', 'x'), option('D', 'x'), option('E', 'x'), option('F', 'x'), option('G', 'x')], 'more options'],
  ] as const) {
    const result = attributesFromOptions('P', options, [])
    assert.equal(result.ok, false, word)
    assert.ok((result as { why: string }).why.includes(word), (result as { why: string }).why)
  }
})

test('a plus that a code would lose is written plus, whatever else the product offers', () => {
  const codes = (values: string) => mapped(attributesFromOptions('P', [option('Material', values)], [])).attributes[0]!.values.map((value) => value.code)
  assert.deepEqual(codes('PLA,PLA+'), ['pla', 'pla-plus'])
  assert.deepEqual(codes('PLA+'), ['pla-plus'])
  assert.deepEqual(codes('C++,A+B'), ['c-plus-plus', 'a-b'])
})

test('variants whose names read as one combination are given no values, and are listed', () => {
  const result = mapped(attributesFromOptions('P', [option('Colour', 'Red,Blue')], [variant('S1', 'P - Red'), variant('S2', 'P — Red'), variant('S3', 'P - Blue')]))
  assert.deepEqual(result.repeated, ['S1', 'S2'])
  assert.deepEqual(result.variants.map((one) => one.values?.[0]?.value ?? null), [null, null, 'blue'])
})

test('a product without options has no attributes and reads no variant', () => {
  assert.deepEqual(attributesFromOptions('P', [], [variant('S1', 'P - Red')]), { ok: true, attributes: [], repeated: [], ambiguous: [], variants: [{ sku: 'S1', values: null }] })
})

test('a name that reads as two combinations in some order of the options is given no values, and is listed with both', () => {
  const kit = (first: string, second: string) => [option(first, 'Red,Black'), option(second, 'Red,Black', 1)]
  for (const options of [kit('Primary', 'Accent'), kit('Accent', 'Primary')]) {
    const result = mapped(attributesFromOptions('P', options, [variant('S1', 'P - Red Black'), variant('S2', 'P - Black Red'), variant('S3', 'P - Red Red')]))
    assert.deepEqual(result.variants.map(({ values }) => values?.map(({ value }) => value) ?? null), [null, null, ['red', 'red']])
    assert.deepEqual(result.ambiguous.map(({ sku, readings }) => [sku, readings.map((reading) => reading.map(({ value }) => value).join(' ')).sort()]), [['S1', ['black red', 'red black']], ['S2', ['black red', 'red black']]])
    assert.deepEqual(result.repeated, [])
  }
})

test('a name with one reading in any order is read, and a second reading in another order only is not passed over', () => {
  const read = (values: [string, string], name: string) => mapped(attributesFromOptions('P', [option('A', values[0]), option('B', values[1], 1)], [variant('S', `P - ${name}`)]))
  assert.deepEqual(read(['Red,Blue', 'Small,Large'], 'Large Red').variants[0]!.values, [{ attribute: 'a', value: 'red' }, { attribute: 'b', value: 'large' }])
  // "Matte Black" in the listed order is one combination; the other order gives another.
  const two = read(['Matte,Black', 'Black,Matte'], 'Matte Black')
  assert.equal(two.variants[0]!.values, null)
  assert.equal(two.ambiguous.length, 1)
})

test('the one rule for a code', () => {
  assert.deepEqual(['PLA+', 'PLA', 'Matte Black'].map(codeOf), ['pla-plus', 'pla', 'matte-black'])
})

test('three and more options, values that hold the separator, and a value that starts another one', () => {
  const read = (lists: string[], name: string) => mapped(attributesFromOptions('P', lists.map((values, index) => option(`O${index}`, values, index)), [variant('S', name)]))
  for (const [lists, name, values, readings] of [
    [['Red,Blue', 'Small,Large', 'Wood,Steel'], 'P - Steel Large Red', ['red', 'large', 'steel'], 0],
    [['A,B', 'C,D', 'E,F', 'G,H'], 'P - A / D / E / H', ['a', 'd', 'e', 'h'], 0],
    [['A/B,A', 'B,C'], 'P - A/B C', ['a-b', 'c'], 0],
    [['PLA,PLA Matte', 'Matte Black,Black'], 'P — PLA / Matte Black', ['pla', 'matte-black'], 0],
    [['PLA,PLA Matte', 'Matte Black,Black'], 'P — PLA Matte / Black', ['pla-matte', 'black'], 0],
    [['PLA,PLA Matte', 'Matte Black,Black'], 'P PLA Matte Black', null, 2],
    [['Red,Black', 'Red,Black'], 'P — Red / Black', null, 2],
    [['Red,Blue', 'Small,Large'], 'P — Large / Red', ['red', 'large'], 0],
  ] as const) {
    const result = read([...lists], name)
    assert.deepEqual(result.variants[0]!.values?.map((each) => each.value) ?? null, values, name)
    assert.equal(result.ambiguous[0]?.readings.length ?? 0, readings, name)
  }
})
