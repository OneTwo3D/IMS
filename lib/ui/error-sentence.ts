/**
 * Turns an unknown error (a server action's `error` text, a thrown value) into a plain sentence for the operator.
 * Import-free, so client files may use it.
 *
 * It only removes what is noise (a leading "Error:" or class name) and, for a few known messages, adds the next step. The
 * server's own message is never replaced, no cause is invented, and an unknown error keeps its text.
 */

/** "Error:", "TypeError:", "MissingFxRateError:", "PrismaClientKnownRequestError:" at the very start, possibly repeated. */
const CLASS_PREFIX = /^(?:[A-Za-z_$][\w$]*)?(?:Error|Exception)(?:\s*\[[^\]]*\])?:\s*/

const NEXT_STEPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Forbidden: missing permission /, 'Ask an administrator for access.'],
  [/^All allocated lines are already covered by active shipments or refunds/, 'Check the shipments on this order; reload the page if they look out of date.'],
  [/^Missing [A-Z]{3} FX rate for [A-Z]{3} on or before /, 'Add the exchange rate under Settings, then try again.'],
  [/^Order not found/, 'Reload the page to check whether the order still exists.'],
]

const DEFAULT_FALLBACK = 'That did not work. Reload the page to check whether anything changed, then try again.'

function textOfError(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw && typeof raw === 'object' && 'message' in raw && typeof raw.message === 'string') return raw.message
  return ''
}

const finished = (text: string) => (/[.!?…]["'”’)\]]?$/.test(text) ? text : `${text}.`)

export function errorSentence(raw: unknown, fallback: string = DEFAULT_FALLBACK): string {
  let text = textOfError(raw).trim()
  while (CLASS_PREFIX.test(text)) text = text.replace(CLASS_PREFIX, '').trim()
  // "Failed" alone is what a caller substitutes for a missing message: it says nothing.
  if (!text || /^failed\.?$/i.test(text)) return fallback
  const step = NEXT_STEPS.find(([pattern]) => pattern.test(text))?.[1]
  const sentence = finished(text)
  return step && !sentence.includes(step) ? `${sentence} ${step}` : sentence
}
