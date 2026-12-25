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
