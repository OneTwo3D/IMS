import type { ReorderMoSkip } from '@/lib/domain/manufacturing/reorder-mo-planning'

/** The longest error text that goes into the operator's skipped note or an activity row. */
export const REORDER_FX_DETAIL_MAX = 160

/**
 * An error message made safe to show: Prisma's multi-line "Invalid `prisma.x.findMany()` invocation" preamble is dropped, whitespace is
 * collapsed and the text is cut to REORDER_FX_DETAIL_MAX. The full error still goes to the server console.
 */
export function sanitizeErrorDetail(e: unknown, max = REORDER_FX_DETAIL_MAX): string {
  const raw = e instanceof Error ? e.message : String(e)
  const text = raw.replace(/Invalid\s+`[^`]*`\s+invocation:?/g, '').replace(/\s+/g, ' ').trim()
  if (!text) return 'unknown error'
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

type ResolvedFx = { ok: true } | { ok: false; error: string }

export type ReorderFxOutcome<F extends ResolvedFx> =
  | { kind: 'ok'; fx: Extract<F, { ok: true }> }
  /** The lookup refused: the currency has no usable rate (or is inactive). */
  | { kind: 'unavailable'; skip: ReorderMoSkip }
  /** The lookup itself threw (a system fault, not a missing rate). `error` is the raw error, for the server console only. */
  | { kind: 'failed'; skip: ReorderMoSkip; error: unknown }

/** One candidate's rate: resolved, refused (skipped, reason fx_rate_unavailable) or failed (the lookup threw, reason fx_lookup_failed with a sanitised detail). */
export async function resolveReorderCandidateFx<F extends ResolvedFx>(
  candidate: { productId: string; sku: string },
  resolve: () => Promise<F>,
): Promise<ReorderFxOutcome<F>> {
  let fx: F
  try {
    fx = await resolve()
  } catch (error) {
    return { kind: 'failed', error, skip: { productId: candidate.productId, sku: candidate.sku, reason: 'fx_lookup_failed', detail: sanitizeErrorDetail(error) } }
  }
  if (!fx.ok) {
    return { kind: 'unavailable', skip: { productId: candidate.productId, sku: candidate.sku, reason: 'fx_rate_unavailable', detail: fx.error } }
  }
  return { kind: 'ok', fx: fx as Extract<F, { ok: true }> }
}

export type ReorderFxRunSummary = {
  /** Set when the run must report failure: nothing was created and at least one lookup threw. */
  error: string | null
  /** One aggregated ERROR activity row for the run's lookup failures, or null when none threw. */
  failureLog: { description: string; metadata: Record<string, unknown> } | null
}

/**
 * The end-of-run verdict on lookup failures. A run that created nothing while some lookup threw is a system fault, not a set of skipped
 * products, so it fails (also when other products were merely skipped for a missing rate). One aggregated ERROR row, not one per product.
 */
export function summariseReorderFxRun(input: { moCount: number; failures: readonly ReorderMoSkip[] }): ReorderFxRunSummary {
  const { moCount, failures } = input
  if (failures.length === 0) return { error: null, failureLog: null }
  const details = [...new Set(failures.map((f) => f.detail ?? 'unknown error'))]
  const shownDetails = details.slice(0, 3).join('; ') + (details.length > 3 ? `; and ${details.length - 3} other error(s)` : '')
  const skus = failures.map((f) => f.sku)
  const shownSkus = skus.slice(0, 10).join(', ') + (skus.length > 10 ? `, and ${skus.length - 10} more` : '')
  return {
    error: moCount === 0 ? `Rate lookup failed (${shownDetails}). No orders were created.` : null,
    failureLog: {
      description: `Reorder MO creation: rate lookup failed for ${failures.length} product(s) (${shownSkus}): ${shownDetails}`,
      metadata: { count: failures.length, skus: skus.slice(0, 50), details: details.slice(0, 10) },
    },
  }
}

/** The skipped note the reorder report shows: products sharing a reason and detail are listed together, so N identical errors read once. */
export function formatReorderSkipNote(skipped: readonly ReorderMoSkip[]): string {
  if (skipped.length === 0) return ''
  const groups = new Map<string, { skus: string[]; label: string }>()
  for (const s of skipped) {
    const label = `${s.reason.replace(/_/g, ' ')}${s.detail ? `: ${s.detail}` : ''}`
    const group = groups.get(label)
    if (group) group.skus.push(s.sku)
    else groups.set(label, { skus: [s.sku], label })
  }
  return ` (skipped ${skipped.length}: ${[...groups.values()].map((g) => `${g.skus.join(', ')} — ${g.label}`).join('; ')})`
}
