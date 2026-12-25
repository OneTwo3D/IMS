/**
 * The variant generator makes one product per combination of option values, so the number of rows is the PRODUCT
 * of the list lengths. Both the Server Action and the on-screen preview count it here BEFORE building any combination.
 */
export const MAX_VARIANT_COMBINATIONS = 500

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
 */
function childNameSuffix(childName: string, parentName: string): string | null {
  const name = childName.normalize('NFKC').trim()
  const parent = parentName.normalize('NFKC').trim()
  const after = name.slice(parent.length)
  const rest = name.toLowerCase().startsWith(parent.toLowerCase()) && /^\s*[-—–:/|,(\[]|^\s+/.test(after)
    ? after.replace(/^\s*[-—–:/|,]?/, '')
    : name.split(/\s[-—–]\s/).slice(1).pop()
  return rest === undefined ? null : rest.trim().replace(/^\((.*)\)$|^\[(.*)\]$/, '$1$2')
}

/** Every way `text` reads as one value from each attribute; `ordered` keeps the attributes in their listed order. */
function readValues(text: string, values: string[][], ordered: boolean): string[][] {
  const found: string[][] = []
  const picked: string[] = new Array(values.length)
  const unused = new Set(values.keys())
  const walk = (rest: string) => {
    if (unused.size === 0) {
      if (rest === '') found.push([...picked])
      return
    }
    for (const i of ordered ? [values.length - unused.size] : [...unused]) {
      for (const value of values[i]!) {
        if (rest !== value && !rest.startsWith(`${value} `)) continue
        unused.delete(i)
        picked[i] = value
        walk(rest.slice(value.length + 1))
        unused.add(i)
      }
    }
  }
  walk(text)
  return found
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

/**
 * Reads the children against the current attributes. `has` says whether a combination is already taken; `unmatched` lists
 * the children that are not exactly one current combination, for a person to check.
 */
export function readExistingCombinations(children: { sku: string; name: string }[], parentName: string, optionValues: string[][]) {
  const values = optionValues.map((list) => [...new Set(list.map(normaliseCombinationText))])
  const keys = new Set<string>()
  const partial: string[] = []
  const unmatched: string[] = []
  for (const child of children) {
    const suffix = childNameSuffix(child.name, parentName)
    const text = normaliseCombinationText(suffix ?? child.name)
    // Listed order first: with a value shared by two attributes, "White Black" must not also take "Black White".
    let read = readValues(text, values, true)
    if (read.length === 0) read = readValues(text, values, false)
    for (const combination of read) keys.add(JSON.stringify(combination))
    if (read.length > 0) continue
    unmatched.push(child.sku)
    if (suffix !== null) partial.push(text)
  }
  return {
    unmatched: unmatched.sort(),
    // A child with MORE than these values (an attribute was since removed) already covers the combination.
    has: (combination: string[]) => {
      const wanted = combination.map(normaliseCombinationText)
      return keys.has(JSON.stringify(wanted)) || partial.some((text) => holdsAll(text, wanted))
    },
  }
}
