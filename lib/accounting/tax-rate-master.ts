/**
 * THE TAX-RATE MASTER GUARD: the accounting system is the master of tax rates, and IMS never writes one to it.
 *
 * Owner answer 2026-10-09 (lib/security/writer-ownership-map.ts, operation `tax-rate`): an operator maintains tax rates by hand in
 * the accounting system in the first phase, and from the live phase no component writes them; IMS only READS them (the stored list,
 * the drift sweep, the mapping UI) and syncs onward. The IMS write paths (the operator action that created missing rates, and the
 * queued TAX_RATE_SYNC job that pushed a saved rate) were therefore retired, not left behind a setting that could switch them back on.
 *
 * ONE constant carries the reason, so every refusal says the same thing: the operator action, the enqueue site and the queue processor
 * (for a TAX_RATE_SYNC row that was queued before the retirement) all return this text, and no setting can lift it.
 */
export const TAX_RATE_MASTER_REFUSAL =
  'Tax rates are mastered in the accounting system: IMS no longer creates or updates them there. '
  + 'Create or change the tax rate in the accounting system; IMS reads it from there.'

/** What a refused tax-rate write returns. `refused` is a literal so a caller cannot mistake it for a queued or sent write. */
export type TaxRateWriteRefusal = { refused: true; message: string }

/** The one refusal. Callers return it; nothing here reads a setting, because there is no setting that allows the write. */
export function refuseTaxRateWrite(): TaxRateWriteRefusal {
  return { refused: true, message: TAX_RATE_MASTER_REFUSAL }
}
