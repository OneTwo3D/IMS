import { combinationKey, combinationKeysBySeparator, combinationKeysInAnyOrder, countVariantCombinations, createCombinationReader, MAX_VARIANT_ATTRIBUTES, MAX_VARIANT_COMBINATIONS, parseOptionValues, variantCombinations } from '@/lib/products/variant-combinations'

/**
 * THE OLD VARIANT OPTIONS AS ATTRIBUTES. A variable product holds its options as `ProductOption` rows (a name and comma-separated values) and a variant says which values it is only in its
 * name. This reads both into list attributes used for variations and, per variant, its values. It writes nothing and changes nothing in `ProductOption`.
 *
 * Nothing is guessed: a variant whose name is not exactly one combination has no values (`null`), in whatever order of the options the name is read, and options that cannot become codes without
 * losing one of them are refused.
 */
export type OptionRow = { name: string; values: string; sortOrder: number }
export type OptionAttribute = { code: string; label: string; position: number; values: { code: string; label: string; position: number }[] }
export type OptionVariant = { sku: string; values: { attribute: string; value: string }[] | null }
/** `repeated`: the variants whose names read as the same combination. `ambiguous`: those whose name reads as more than one, with those readings. None of either is given values. */
export type OptionsAsAttributes = { ok: true; attributes: OptionAttribute[]; variants: OptionVariant[]; repeated: string[]; ambiguous: { sku: string; readings: NonNullable<OptionVariant['values']>[] }[] } | { ok: false; why: string }

const slug = (label: string) =>
  label.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 200)

/**
 * THE ONE RULE FOR THE CODE of an attribute and of a value, whether it comes from an old option or from a term of the shop (import/taxonomy.ts), so that one thing cannot get two codes.
 * Lower case a-z, 0-9 and hyphens, accents dropped. A `+` that would be lost, leaving the code of the text without it, is written `plus`
 * ("PLA+" is `pla-plus`). It depends on the text alone, so not on which product is read first.
 */
export const codeOf = (label: string) =>
  label.includes('+') && slug(label) === slug(label.replaceAll('+', '')) ? slug(label.replaceAll('+', ' plus ')) : slug(label)

/** The labels with their codes, the same label (in any letter case) once; or the label that cannot have a code of its own. */
function coded(labels: readonly string[]): { code: string; label: string; position: number }[] | string {
  const byCode = new Map<string, string>()
  for (const label of labels) {
    const code = codeOf(label)
    const holder = byCode.get(code)
    if (code === '' || (holder !== undefined && holder.toLowerCase() !== label.toLowerCase())) return label
    if (holder === undefined) byCode.set(code, label)
  }
  return [...byCode].map(([code, label], position) => ({ code, label, position }))
}

export function attributesFromOptions(parentName: string, options: readonly OptionRow[], variants: readonly { sku: string; name: string }[]): OptionsAsAttributes {
  const ordered = [...options].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
  const lists = ordered.map((option) => parseOptionValues(option.values))
  const empty = ordered.find((_, index) => lists[index]!.length === 0)
  if (empty) return { ok: false, why: `${empty.name}: an option without values` }
  // The limits of the variant generator, without which reading the names has no bound.
  if (ordered.length > MAX_VARIANT_ATTRIBUTES || countVariantCombinations(lists) > MAX_VARIANT_COMBINATIONS) return { ok: false, why: 'more options or combinations than a product can have' }

  const names = coded(ordered.map((option) => option.name))
  const twice = ordered.find((option, index) => ordered.findIndex((other) => other.name.toLowerCase() === option.name.toLowerCase()) < index)
  if (typeof names === 'string' || twice) return { ok: false, why: `${typeof names === 'string' ? names : twice!.name}: the option names do not give one code each` }
  const attributes: OptionAttribute[] = []
  for (const [index, name] of names.entries()) {
    const values = coded(lists[index]!)
    if (typeof values === 'string') return { ok: false, why: `${name.label}: the value ${values} does not give a code of its own` }
    attributes.push({ ...name, values })
  }

  const axes = attributes.map((attribute) => attribute.values.map((value) => value.label))
  const combinations = attributes.length === 0 ? [] : variantCombinations(axes)
  const read = createCombinationReader(parentName, axes)
  const byKey = new Map(combinations.map((combination) => [combinationKey(combination), combination]))
  const valuesOf = (labels: string[]) => labels.map((label, index) => {
    const attribute = attributes[index]!
    return { attribute: attribute.code, value: attribute.values.find((value) => combinationKey([value.label]) === combinationKey([label]))!.code }
  })
  const readings = variants.map((variant) => {
    // The form the WooCommerce import writes is clear from its separators: the parts are not cut anywhere else, and only their order can be open.
    const parted = combinationKeysBySeparator(parentName, variant.name, axes)?.filter((key) => byKey.has(key))
    const match = read([variant]).match
    const hits = combinations.filter((combination) => match(combination) !== null)
    // Else: what the name reads as in the listed order, and in any other (the listed order is not preferred). A name that only looks like a combination is one of the readings listed.
    const keys = new Set(parted?.length ? parted : [...hits.map(combinationKey), ...combinationKeysInAnyOrder(parentName, variant.name, axes).filter((key) => byKey.has(key))])
    const only = parted?.length
      ? (keys.size === 1 ? byKey.get([...keys][0]!)! : null)
      : keys.size === 1 && hits.length === 1 && 'exists' in match(hits[0]!)! ? hits[0]! : null
    return { sku: variant.sku, exact: only, several: keys.size > 1 ? [...keys].sort().map((key) => valuesOf(byKey.get(key)!)) : null }
  })
  const count = new Map<string, number>()
  for (const { exact } of readings) if (exact) count.set(combinationKey(exact), (count.get(combinationKey(exact)) ?? 0) + 1)
  const isRepeated = (exact: string[] | null) => exact !== null && count.get(combinationKey(exact))! > 1
  return {
    ok: true,
    attributes,
    repeated: readings.filter(({ exact }) => isRepeated(exact)).map(({ sku }) => sku),
    ambiguous: readings.flatMap(({ sku, several }) => (several ? [{ sku, readings: several }] : [])),
    variants: readings.map(({ sku, exact }) => ({ sku, values: exact && !isRepeated(exact) ? valuesOf(exact) : null })),
  }
}
