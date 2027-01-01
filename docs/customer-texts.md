# Customer emails and documents in the order's language

What a customer reads from IMS, in English, German, French and Spanish.

**The emails are switched off by default.** With `customer_language_enabled` on, the order, invoice and quotation emails are rendered from here (`lib/localized-customer-email.ts`); the refund email always is (English while the setting is off). The document renderer is not in use: the PDFs IMS prints are unchanged.

## Where it is

| Part | Place |
|---|---|
| Texts (emails and document labels) | `lib/domain/shop-emails/messages/{en,de,fr,es}.json` |
| Language choice, money, dates, country names | `lib/domain/shop-emails/locale.ts` |
| Email kinds (one template each, listed in `templates/index.ts`) | `lib/domain/shop-emails/templates/` |
| Email renderer: subject, HTML and plain text | `lib/domain/shop-emails/render.ts` |
| Invoice and credit note: content, then PDF | `lib/domain/customer-documents/model.ts`, `render.ts` |
| VAT sentences (approved by the owner, 1 January 2027) | `lib/domain/customer-documents/vat-wording.ts` |

## Rules

- The caller passes the language (the order's `SalesOrder.language`). Empty or unknown reads as English.
- German and Spanish address the customer informally, French formally.
- Money (owner's guidance, 1 January 2027): always the currency's own number of decimals, thousands separated. English puts the mark first: `€1,250.50`, `EUR 1,250.50`. German and Spanish `1.250,50 €`, French `1 250,50 €`: behind the figure, with a no-break space there and between French thousands. Currencies without a symbol of their own print their code in the same place (`NOK 1,250.50`, `1.250,50 NOK`). `£` and `$` lead in every language. Invoices and credit notes print `EUR` instead of `€`; emails print `€`. Staff screens, purchase orders and the older order PDFs are in UK English (`€1,250.50`, `lib/money-symbol.ts`).
- A missing message key or value throws; it is never printed.
- The renderers read no database and no setting. Shop name, legal footer, allowed link hosts and every figure are passed in.
- Emails have no remote images and no tracking pixel. The one image is the shop logo, which the caller attaches to the mail and names by Content-ID (`EmailShop.logo`). A link is written as given, and only to an allowed host.
- A document does not work out VAT: it prints the figures it is given, and refuses figures that do not add up. UK VAT in another currency is refused: a person looks at it.

## Adding an email kind

1. Add a template file in `templates/`.
2. Add its message keys to all four message files.
3. Add one line to `EMAIL_TEMPLATES` in `templates/index.ts`.

## Samples

```
npx tsx scripts/customer-text-samples.ts --out <folder outside the repository>
```

Writes every email (HTML and text) and document (PDF) in the four languages, with an `index.html`. All data is invented.

## Before any of it is used

- A changed VAT sentence is approved by the owner.
- A native reader checks the German, French and Spanish texts.
- The code that wires a document to an order must refuse the orders no invoice may be shown for (`lib/domain/accounting/store-credit-invoice-refusal.ts`).
