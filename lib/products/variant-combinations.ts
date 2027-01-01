/**
 * The variant generator makes one product per combination of option values, so the number of rows is the PRODUCT
 * of the list lengths. Both the Server Action and the on-screen preview count it here BEFORE building any combination.
 */
export const MAX_VARIANT_COMBINATIONS = 500

/**
 * Attributes with one value each add no combinations, so they need a limit of their own: reading a child's name tries the
 * attributes in every order.
 */
export const MAX_VARIANT_ATTRIBUTES = 6
export const VARIANT_ATTRIBUTE_LIMIT_MESSAGE = `A product can have at most ${MAX_VARIANT_ATTRIBUTES} attributes for generating variants. Remove some attributes.`

/** The values of one attribute, as typed: comma-separated. */
export function parseOptionValues(values: string): string[] {
  return values.split(',').map((v) => v.trim()).filter(Boolean)
}

export function countVariantCombinations(optionValues: string[][]): number {
  // Checked first: very long earlier lists overflow to Infinity, and Infinity * 0 is NaN, which no limit catches.
  if (optionValues.some((values) => values.length === 0)) return 0
  return optionValues.reduce((total, values) => total * values.length, 1)
}

export function variantCombinationLimitMessage(count: number): string {
  return `These attributes make ${count.toLocaleString('en-GB')} variant combinations; the limit is ${MAX_VARIANT_COMBINATIONS}. Remove some values or attributes.`
}

// Which combinations already exist. A child stores its values only in its name: the generator writes
// "Parent - S Red", the WooCommerce import "Parent — S / Red", and a hand-added child whatever was typed.

/** Letter case, spacing and the punctuation between values do not tell two combinations apart. */
export function normaliseCombinationText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/(\s+[-—–/|·]\s+|,\s+|\s)+/g, ' ').trim()
}

/**
 * The part of a child name that holds its values: what follows the parent name or, when the parent has since been renamed,
 * what follows the last spaced dash. Null when the name has neither, so the whole name is all there is to read.
 * Given as written and without surrounding brackets, since a value may itself be bracketed.
 */
function childNameSuffixes(childName: string, parentName: string): string[] | null {
  const name = childName.normalize('NFKC').trim()
  const parent = parentName.normalize('NFKC').trim()
  const after = name.slice(parent.length)
  // A child named exactly like its parent holds no values. A minus sign before a number ("Sensor -5") is part of the value.
  const rest = name.toLowerCase().startsWith(parent.toLowerCase()) && /^$|^\s*[-—–:/|,(\[]|^\s+/.test(after)
    ? after.replace(/^(\s*[—–:/|,]|-|\s+-(?!\d))/, '')
    : name.split(/\s[-—–]\s/).slice(1).pop()
  if (rest === undefined) return null
  const written = rest.trim()
  return [...new Set([written, written.replace(/^\((.*)\)$|^\[(.*)\]$/, '$1$2')])]
}

const wordCount = (text: string) => text.split(' ').length

/** Every way `text` reads as one value from each attribute; `ordered` keeps the attributes in their listed order. */
function readValues(text: string, values: string[][], ordered: boolean): string[][] {
  const found: string[][] = []
  const picked: string[] = new Array(values.length)
  const unused = new Set(values.keys())
  // Positions already known to lead nowhere, so values shared by many attributes are not retried in every order.
  const dead = new Set<string>()
  const walk = (rest: string) => {
    if (unused.size === 0) {
      if (rest === '') found.push([...picked])
      return
    }
    const state = `${rest.length}:${[...unused].sort().join()}`
    if (dead.has(state)) return
    const before = found.length
    for (const i of ordered ? [values.length - unused.size] : [...unused]) {
      for (const value of values[i]!) {
        if (rest !== value && !rest.startsWith(`${value} `)) continue
        unused.delete(i)
        picked[i] = value
        walk(rest.slice(value.length + 1))
        unused.add(i)
      }
    }
    if (found.length === before) dead.add(state)
  }
  walk(text)
  return found
}

/**
 * A name in the form the WooCommerce import writes ("Parent — S / Red"), read at that separator alone: every way its parts fit the attributes, one part each, in any order, as `combinationKey`s.
 * Null where the name is not of that form, where the parts are not one per attribute, where a value holds a slash itself, or where no order fits: the caller then reads the name the other way.
 */
export function combinationKeysBySeparator(parentName: string, childName: string, optionValues: string[][]): string[] | null {
  if (optionValues.length < 2) return null
  const values = optionValues.map((list) => [...new Set(list.map(normaliseCombinationText))])
  if (values.some((list) => list.some((value) => value.includes('/')))) return null
  const found = new Set<string>()
  for (const suffix of childNameSuffixes(childName, parentName) ?? []) {
    const parts = suffix.split(/\s+\/\s+/)
    if (parts.length !== values.length) continue
    const picked: string[] = new Array(values.length)
    const unused = new Set(values.keys())
    const walk = (at: number) => {
      if (at === parts.length) {
        found.add(JSON.stringify(picked))
        return
      }
      const part = normaliseCombinationText(parts[at]!)
      for (const index of [...unused]) {
        if (!values[index]!.includes(part)) continue
        unused.delete(index)
        picked[index] = part
        walk(at + 1)
        unused.add(index)
      }
    }
    walk(0)
  }
  return found.size > 0 ? [...found] : null
}

/**
 * Every combination that a child name reads as with the attributes in ANY order, as `combinationKey`s: for a caller that may not take the listed order's reading over another one (the product
 * import). `createCombinationReader` below does take it, and is unchanged.
 */
export function combinationKeysInAnyOrder(parentName: string, childName: string, optionValues: string[][]): string[] {
  if (optionValues.length === 0) return []
  const values = optionValues.map((list) => [...new Set(list.map(normaliseCombinationText))])
  const fewest = values.reduce((sum, list) => sum + Math.min(...list.map(wordCount)), 0)
  const most = values.reduce((sum, list) => sum + Math.max(...list.map(wordCount)), 0)
  const texts = (childNameSuffixes(childName, parentName) ?? [childName]).map(normaliseCombinationText)
  const found = texts.filter((text) => wordCount(text) >= fewest && wordCount(text) <= most).flatMap((text) => readValues(text, values, false))
  return [...new Set(found.map((combination) => JSON.stringify(combination)))]
}

/** True when every value of the combination appears in `text` as whole words, each in its own place. */
function holdsAll(text: string, combination: string[]): boolean {
  let rest = ` ${text} `
  return [...combination].sort((a, b) => b.length - a.length).every((value) => {
    const found = rest.includes(` ${value} `)
    rest = rest.replace(` ${value} `, ' \n ')
    return found
  })
}

export const combinationKey = (combination: string[]) => JSON.stringify(combination.map(normaliseCombinationText))

export function variantCombinations(optionValues: string[][]): string[][] {
  return optionValues.reduce<string[][]>((acc, list) => acc.flatMap((combo) => list.map((v) => [...combo, v])), [[]])
}

/** A name as written, so that brackets and values that are punctuation survive the comparison. */
const asWritten = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

/**
 * Reads children against the current attributes; each child is parsed once however often it is passed in. `match` says
 * whether a combination is taken, or names a child that looks like it (it holds all the values among others, or its name reads
 * as this combination and as another one it already stands for); `unmatched` lists the children
 * that are not exactly one current combination, for a person to check.
 */
export function createCombinationReader(parentName: string, optionValues: string[][]) {
  const values = optionValues.map((list) => [...new Set(list.map(normaliseCombinationText))])
  const fewest = values.reduce((sum, list) => sum + Math.min(...list.map(wordCount)), 0)
  const most = values.reduce((sum, list) => sum + Math.max(...list.map(wordCount)), 0)

  // What the generator and the WooCommerce import would call each combination, whole and after the parent name.
  const names = new Map<string, string[]>()
  const suffixes = new Map<string, string[]>()
  const add = (map: Map<string, string[]>, text: string, key: string) => map.set(asWritten(text), [...(map.get(asWritten(text)) ?? []), key])
  for (const combo of variantCombinations(optionValues)) {
    const key = combinationKey(combo)
    add(names, `${parentName} - ${combo.join(' ')}`, key)
    add(names, `${parentName} — ${combo.join(' / ')}`, key)
    add(suffixes, combo.join(' '), key)
    add(suffixes, combo.join(' / '), key)
  }

  const read = (name: string): { keys: string[]; partial: string | null } => {
    const named = names.get(asWritten(name))
    if (named) return { keys: named, partial: null }
    const rest = childNameSuffixes(name, parentName)
    const written = rest?.map((text) => suffixes.get(asWritten(text))).find(Boolean)
    if (written) return { keys: written, partial: null }
    const texts = (rest ?? [name]).map(normaliseCombinationText)
    const fitting = texts.filter((text) => wordCount(text) >= fewest && wordCount(text) <= most)
    // Listed order first: with a value shared by two attributes, "White Black" must not also take "Black White".
    for (const ordered of [true, false]) {
      for (const text of fitting) {
        const found = readValues(text, values, ordered)
        if (found.length > 0) return { keys: found.map((combination) => JSON.stringify(combination)), partial: null }
      }
    }
    return { keys: [], partial: rest ? texts.at(-1)! : null }
  }

  const parsed = new Map<string, ReturnType<typeof read>>()
  return (children: { sku: string; name: string }[]) => {
    const keys = new Set<string>()
    // "PLA Matte Black" is "PLA" + "Matte Black" and also "PLA Matte" + "Black". One child is one combination.
    const ambiguous: { sku: string; keys: string[] }[] = []
    const partial: { sku: string; text: string }[] = []
    const unmatched: string[] = []
    for (const child of [...children].sort((a, b) => a.sku.localeCompare(b.sku))) {
      const result = parsed.get(child.name) ?? read(child.name)
      parsed.set(child.name, result)
      const readings = [...new Set(result.keys)]
      if (readings.length === 1) keys.add(readings[0]!)
      if (readings.length > 1) ambiguous.push({ sku: child.sku, keys: readings })
      if (readings.length > 0) continue
      unmatched.push(child.sku)
      if (result.partial !== null) partial.push({ sku: child.sku, text: result.partial })
    }
    // Each takes the first of its readings that no other child stands for; the readings left over are reported, not skipped.
    for (const child of ambiguous) {
      const free = child.keys.find((key) => !keys.has(key))
      if (free) keys.add(free)
    }
    return {
      unmatched,
      match: (combination: string[]): { exists: true } | { likeSku: string } | null => {
        const key = combinationKey(combination)
        if (keys.has(key)) return { exists: true }
        const sameName = ambiguous.find((child) => child.keys.includes(key))
        if (sameName) return { likeSku: sameName.sku }
        // A child with MORE than these values may be it (an attribute or a value since removed), or may be something else.
        const wanted = combination.map(normaliseCombinationText)
        const like = partial.find((child) => holdsAll(child.text, wanted))
        return like ? { likeSku: like.sku } : null
      },
    }
  }
}
