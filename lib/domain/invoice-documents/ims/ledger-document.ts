/**
 * The posted accounting entry as IMS renders a customer document from it, in connector-neutral form. Amounts are the ledger's own decimal
 * text. Made by the connector's read (lib/connectors/xero/posted-document-read.ts); a credit note reads into the same shape.
 */
export type PostedLedgerLine = {
  description: string
  quantity: string
  /** The line amount as the ledger states it: with VAT when `amountsInclusive`, without it otherwise. */
  lineAmount: string
  taxAmount: string
  taxType: string
  accountCode: string
  itemCode: string
}

export type PostedLedgerDocument = {
  id: string
  number: string
  /** DRAFT, SUBMITTED, AUTHORISED, PAID, VOIDED, DELETED. */
  status: string
  /** YYYY-MM-DD */
  date: string
  dueDate: string | null
  currency: string
  /** Units of `currency` per one unit of the base currency, when the ledger states one. */
  currencyRate: string | null
  amountsInclusive: boolean
  subTotal: string
  totalTax: string
  total: string
  amountDue: string | null
  reference: string | null
  contactName: string | null
  lines: PostedLedgerLine[]
}
