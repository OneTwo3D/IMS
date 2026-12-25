/**
 * Plain-wording and focus helpers for form validation errors (UI only).
 * The server's validation is unchanged; this only rewrites how a schema
 * message reads next to its field, and moves the user to the first problem.
 */

/** Raw schema messages that mean "this required value is empty or missing". */
const EMPTY_PATTERNS: RegExp[] = [
  /^too small: expected string to have >=\s*1 characters?$/i,
  /^string must contain at least 1 character\(s\)$/i,
  /^too_small$/i,
  /^required$/i,
  /^invalid input: expected \w+, received undefined$/i,
  /^invalid input: expected string, received null$/i,
]

/** "Enter a SKU" / "Enter an item name": picks a/an from the label's first letter. */
function enterPhrase(label: string): string {
  const trimmed = label.trim()
  // Acronyms (SKU, MPN, EAN) read "an" by letter sound, keep it simple: vowel or S/M/N/F/H/L/R/X acronym.
  const isAcronym = trimmed.length > 1 && trimmed === trimmed.toUpperCase()
  const article = isAcronym
    ? (/^[AEFHILMNORSX]/.test(trimmed) ? 'an' : 'a')
    : (/^[aeiou]/i.test(trimmed) ? 'an' : 'a')
  const noun = isAcronym ? trimmed : trimmed.charAt(0).toLowerCase() + trimmed.slice(1)
  return `Enter ${article} ${noun}`
}

/**
 * Rewrite a raw schema message into plain wording for `label` (e.g. "SKU").
 * Messages that are already readable pass through unchanged.
 */
export function friendlyFieldError(label: string, message: string | undefined | null): string {
  const raw = (message ?? '').trim()
  if (!raw) return ''
  if (EMPTY_PATTERNS.some((p) => p.test(raw))) return `${enterPhrase(label)}.`
  const tooBig = /^too big: expected string to have <=\s*(\d+) characters?$/i.exec(raw)
  if (tooBig) return `${label} must be ${tooBig[1]} characters or fewer.`
  if (/^invalid input: expected number, received (nan|string)$/i.test(raw)) return `${label} must be a number.`
  return raw
}

/** First message for a field from a Zod `fieldErrors` map, in plain wording. */
export function fieldErrorText(
  errors: Record<string, string[] | undefined> | undefined,
  key: string,
  label: string,
  dismissed?: ReadonlySet<string>,
): string | undefined {
  if (dismissed?.has(key)) return undefined
  const first = errors?.[key]?.[0]
  return first ? friendlyFieldError(label, first) : undefined
}

/**
 * Scroll to and focus the first invalid control (aria-invalid="true") under
 * `root`. Returns true when one was found. Native `scrollIntoView` + `focus`;
 * `preventScroll` on focus so the smooth centring is not fought by the browser.
 */
export function focusFirstInvalid(root: ParentNode | null | undefined): boolean {
  const el = root?.querySelector<HTMLElement>('[aria-invalid="true"]')
  if (!el) return false
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  el.focus({ preventScroll: true })
  return true
}
