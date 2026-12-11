### One money formatter on screens (UI)
- Purchase-order, sales-order, inventory and dashboard screens now print amounts the way the analytics reports do: thousands separators and the symbol in front, so 12345.67 shows as £12,345.67 and a euro amount as €23.99 (it was 23.99€ on those screens). Negatives stay -£5.00; a missing amount shows an em dash.
- Display only: stored values, calculations, API payloads and issued documents (PDF, e-mail, invoice, credit note) are unchanged; documents keep their own formatter, now named formatMoneyDocument.

Docs: none — display-only number formatting on screens; no help page describes the previous separator-less style.
