### Gift-card lines stay on No VAT on EU IOSS / VOEC / DDP and B2B orders (Xero)
- The EU scheme treatment no longer re-types a gift-card / multi-purpose voucher line to the scheme's zero-rated code: it stays on No VAT (`NONE`, kind `gift-card-no-tax`). The recovered-VAT line is the VAT WooCommerce collected, which a voucher never carries, so the VAT line and the rounding check are unchanged. The same holds for an EU business sale zero-rated on the B2B route.
- A line the plugin flagged `unknown` and an operator settled as a gift card on the Sync > Exceptions resolution screen now also stays on No VAT on those orders (when it carries no tax rate and no tax).
Docs: help-docs/xero-sync.md (Gift cards bullet in the EU scheme treatment section) updated.
