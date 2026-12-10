### WooCommerce stock push: completed-history read no longer repeats on every push (woocommerce)
- A completed WooCommerce order that IMS never imported and that was created before the first order IMS imported no longer stops the covered-history boundary from being proven, so poll-mode stores stop rereading all completed history on every push. A store whose full completed read cannot be proven is retried at most every 6 hours; pushes in between report the same incomplete, forced-zero-only picture without the 100-page read. Still fail-closed, and nothing new is written to WooCommerce.

Docs: none — internal stock-push read behaviour; the completed-history boundary is not documented in help-docs.
