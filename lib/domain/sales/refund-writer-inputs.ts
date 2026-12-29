/**
 * WHAT THE REFUND WRITER IS HANDED, read before its transaction (each read has its own connection): the credit note prefix, the
 * accounting chart and whether a credit note will be posted. Shared by `createRefund` and by callers that run the writer inside a
 * transaction of their own (lib/domain/returns/case-refund-steps.ts).
 */
import { getAccountingSettings, isAccountingSyncTypeEnabledFor } from '@/lib/accounting'

/** Whether refunds are written under the EU scheme: also read by the order page, whose refund preview must decide as the writer will. */
export async function euVatSchemeSnapshotOn(accountingSettings: { connector: string | null } | null): Promise<boolean> {
  return accountingSettings?.connector === 'xero' && await isAccountingSyncTypeEnabledFor('xero', 'SALES_INVOICE')
}

export async function readRefundWriterInputs(internalBypassToken?: symbol) {
  const { getNumberingFormats } = await import('@/app/actions/company')
  const [numbering, accountingSettings] = await Promise.all([
    // scjz.71: internal callers (the payment-poller chargeback) have no session, so
    // pass the bypass through to skip getNumberingFormats' requireAuth (NEXT_REDIRECT).
    getNumberingFormats(internalBypassToken ? { internalBypassToken } : undefined),
    getAccountingSettings().catch(() => null),
  ])

  // o3d-w00 (Codex r8 #6): the posted-VAT fence is gated on a credit note ACTUALLY being posted,
  // which is not the same as an accounting plugin being enabled — both connector queues no-op when
  // the connector's sync is off or its CREDIT_NOTE type is set to `off`. Gating on plugin
  // activation refused (and quarantined) refunds on stores that had deliberately turned
  // credit-note posting off, over a ledger entry nobody was going to write.
  // o3d-j625: asked of the CHART'S connector, not of whichever is active by now —
  // `isAccountingSyncTypeEnabled` resolves the connector for itself, which is the same second
  // resolution one layer down, and this verdict gates the posted-VAT fence on a document whose
  // account codes are already fixed.
  const creditNotePostingEnabled = accountingSettings
    ? (accountingSettings.connector
        ? await isAccountingSyncTypeEnabledFor(accountingSettings.connector, 'CREDIT_NOTE')
        : false)
    // The chart read above FAILED (`.catch(() => null)`), and "we could not find out" is not
    // evidence that nothing posts — this boolean ARMS a money fence, so it stays armed. o3d-j625 is
    // about removing a second resolution, not about relaxing this gate, and `false` here would have
    // disarmed the posted-VAT fence on exactly the runs where least is known.
    : true
  // IOSS credit notes: asked of the chart's connector once, here. Off (the default) the writer snapshots nothing and the refund is written exactly as before.
  const euVatSchemeSnapshot = await euVatSchemeSnapshotOn(accountingSettings)
  return { creditNotePrefix: numbering.cn_prefix, accountingSettings, creditNotePostingEnabled, euVatSchemeSnapshot }
}
