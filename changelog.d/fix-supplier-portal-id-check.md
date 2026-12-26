### Supplier portal: order and product ids are checked (security)

- The supplier portal now accepts only a plain id when a supplier opens a request for quotation, submits a quote or proposes a product change. Before, a signed-in supplier could send a search filter instead when submitting a quote, and the refusal named products on other suppliers' orders.

Docs: none — the supplier portal looks and works the same for suppliers; only malformed ids are refused.
