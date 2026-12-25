import { scrubString } from '@/lib/observability/scrub'

/** Default excerpt length for an upstream response body quoted inside an error message. */
export const UPSTREAM_BODY_EXCERPT_MAX = 200

// The whole body is scrubbed up to this many characters (a hard cost bound); the scrubber needs a quoted value to be COMPLETE to match it.
const SCRUB_WINDOW = 65536

/** A window cut mid-token leaves an unterminated quoted value the scrubber cannot match: drop everything from the last unmatched quote. */
function dropUnterminatedQuote(text: string): string {
  let cut = text.length
  for (const quote of ['"', "'", '`']) {
    const count = text.split(quote).length - 1
    if (count % 2 === 1) cut = Math.min(cut, text.lastIndexOf(quote))
  }
  return text.slice(0, cut)
}

/**
 * A short, safe excerpt of an upstream (third-party) response body, for quoting in a thrown error or a stored `lastError`.
 *
 * Error messages reach the error tracker as free text and are shown to operators, and an upstream body can hold customer or product text
 * or a credential in a form no scrubber knows. So the body is never quoted whole: it is whitespace-collapsed, run through the shared
 * scrubber (credential patterns, URL queries, e-mail addresses), THEN cut to `max` characters (cut last, so a token is never half-cut
 * into something the patterns no longer recognise; a body longer than the 64 KiB scrub window has its unterminated trailing quoted value dropped first). Non-string bodies are JSON-encoded first. Returns '' for an empty/absent body, so a
 * caller can write `status ${s}${excerpt ? `: ${excerpt}` : ''}`. Never throws.
 */
export function describeUpstreamBody(body: unknown, opts?: { max?: number } | null): string {
  try {
    const requested = opts?.max
    const max = Number.isInteger(requested) && (requested as number) > 0 ? (requested as number) : UPSTREAM_BODY_EXCERPT_MAX
    let text: string
    if (typeof body === 'string') text = body
    else if (body === null || body === undefined) return ''
    else text = JSON.stringify(body) ?? ''
    const truncated = text.length > SCRUB_WINDOW
    let window = text.slice(0, SCRUB_WINDOW).replace(/\s+/g, ' ').trim()
    if (truncated) window = dropUnterminatedQuote(window)
    const clean = scrubString(window)
    if (!clean) return ''
    return clean.length > max || truncated ? `${clean.slice(0, max)}…` : clean
  } catch {
    return '[unreadable body]'
  }
}
