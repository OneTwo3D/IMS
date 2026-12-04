import { scrubString } from '@/lib/observability/scrub'

/** Default excerpt length for an upstream response body quoted inside an error message. */
export const UPSTREAM_BODY_EXCERPT_MAX = 200

// Scrubbing runs over a bounded prefix so a multi-megabyte HTML error page costs nothing.
const SCRUB_WINDOW_FACTOR = 8
const SCRUB_WINDOW_MIN = 2048

/**
 * A short, safe excerpt of an upstream (third-party) response body, for quoting in a thrown error or a stored `lastError`.
 *
 * Error messages reach the error tracker as free text and are shown to operators, and an upstream body can hold customer or product text
 * or a credential in a form no scrubber knows. So the body is never quoted whole: it is whitespace-collapsed, run through the shared
 * scrubber (credential patterns, URL queries, e-mail addresses), THEN cut to `max` characters (cut last, so a token is never half-cut
 * into something the patterns no longer recognise). Non-string bodies are JSON-encoded first. Returns '' for an empty/absent body, so a
 * caller can write `status ${s}${excerpt ? `: ${excerpt}` : ''}`. Never throws.
 */
export function describeUpstreamBody(body: unknown, opts: { max?: number } = {}): string {
  const max = Number.isInteger(opts.max) && (opts.max as number) > 0 ? (opts.max as number) : UPSTREAM_BODY_EXCERPT_MAX
  try {
    let text: string
    if (typeof body === 'string') text = body
    else if (body === null || body === undefined) return ''
    else text = JSON.stringify(body) ?? ''
    const window = text.slice(0, Math.max(max * SCRUB_WINDOW_FACTOR, SCRUB_WINDOW_MIN))
    const clean = scrubString(window.replace(/\s+/g, ' ').trim())
    if (!clean) return ''
    return clean.length > max || text.length > window.length ? `${clean.slice(0, max)}…` : clean
  } catch {
    return '[unreadable body]'
  }
}
