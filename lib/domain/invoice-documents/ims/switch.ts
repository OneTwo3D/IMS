/**
 * The switch for invoice PDFs IMS makes itself, and the instant it was switched on. OFF BY DEFAULT: only an explicit `true` with a readable
 * start instant turns it on. Invoices posted before the instant keep the accounting system's PDF. Set with `npm run settings:set`, which
 * writes the instant in the same transaction (lib/domain/settings/system-switches.ts).
 */
export const IMS_INVOICE_PDF_SWITCH_KEY = 'ims_invoice_pdf_enabled'
export const IMS_INVOICE_PDF_STARTED_AT_KEY = 'ims_invoice_pdf_started_at'

/** The same for customer credit note PDFs, a switch of its own. Credit notes posted before its instant keep today's behaviour. */
export const IMS_CREDIT_NOTE_PDF_SWITCH_KEY = 'ims_credit_note_pdf_enabled'
export const IMS_CREDIT_NOTE_PDF_STARTED_AT_KEY = 'ims_credit_note_pdf_started_at'
