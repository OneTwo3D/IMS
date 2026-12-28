import { combinationKey, countVariantCombinations, createCombinationReader, MAX_VARIANT_ATTRIBUTES, MAX_VARIANT_COMBINATIONS, parseOptionValues, variantCombinations } from '@/lib/products/variant-combinations'

/**
 * THE OLD VARIANT OPTIONS AS ATTRIBUTES. A variable product holds its options as `ProductOption` rows (a name and comma-separated values) and a variant says which values it is only in its
 * name. This reads both into list attributes used for variations and, per variant, its values. It writes nothing and changes nothing in `ProductOption`.
 *
 * Nothing is guessed: a variant whose name is not exactly one combination has no values (`null`), and options that cannot become codes without losing one of them are refused.
 */
export type OptionRow = { name: string; values: string; sortOrder: number }
export type OptionAttribute = { code: string; label: string; position: number; values: { code: string; label: string; position: number }[] }
export type OptionVariant = { sku: string; values: { attribute: string; value: string }[] | null }
export type OptionsAsAttributes = { ok: true; attributes: OptionAttribute[]; variants: OptionVariant[] } | { ok: false; why: string }

/** Lower case a-z, 0-9 and hyphens, accents dropped: the form an attribute's or a value's code has. */
const codeOf = (label: string) =>
  label.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 200)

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
  if (typeof names === 'string' || names.length !== ordered.length) return { ok: false, why: `${typeof names === 'string' ? names : ordered[0]!.name}: the option names do not give one code each` }
  const attributes: OptionAttribute[] = []
  for (const [index, name] of names.entries()) {
    const values = coded(lists[index]!)
    if (typeof values === 'string') return { ok: false, why: `${name.label}: the value ${values} does not give a code of its own` }
    attributes.push({ ...name, values })
  }

  const axes = attributes.map((attribute) => attribute.values.map((value) => value.label))
  const combinations = attributes.length === 0 ? [] : variantCombinations(axes)
  const read = createCombinationReader(parentName, axes)
  return {
    ok: true,
    attributes,
    variants: variants.map((variant) => {
      const match = read([variant]).match
      const hits = combinations.map((combination) => ({ combination, found: match(combination) })).filter((hit) => hit.found !== null)
      // A name that reads as two combinations answers for both, the second as a look-alike: neither is taken.
      const exact = hits.length === 1 && 'exists' in hits[0]!.found! ? hits[0]!.combination : null
      return {
        sku: variant.sku,
        values: exact && exact.map((label, index) => {
          const attribute = attributes[index]!
          return { attribute: attribute.code, value: attribute.values.find((value) => combinationKey([value.label]) === combinationKey([label]))!.code }
        }),
      }
    }),
  }
}
