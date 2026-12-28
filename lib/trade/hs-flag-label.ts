/**
 * Operator-facing text for an HS validation flag. `not_in_2026` is a stored value shared with the
 * hs-code-woo plugin and keeps its name, although the CN list it refers to changes every year.
 * Import-free: client components use it.
 */
export function hsFlagLabel(flag: string): string {
  return flag === 'not_in_2026' ? 'not in CN list' : flag
}
