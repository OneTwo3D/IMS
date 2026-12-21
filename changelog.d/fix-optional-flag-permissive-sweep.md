### Four accounting checks no longer read an omitted input as the permissive answer (accounting)
- A bill-payment registration row that did not name its connector was treated as a registered connector's pre-call work and superseded, queuing a second supplier payment; it now counts as unknown and refuses.
- An order whose store-credit column was never read (a query that left it out) was treated as carrying no store credit and could be invoiced at the full goods value; it now counts as carrying credit and is withheld. An explicit stored none still posts.
- A WooCommerce tax rate whose active flag was not reported was treated as active; only an explicit active rate now posts.
- When no accounting connector could be named, a refund's Allocated Inventory relief was netted against the reversal without its cross-ledger check; it is now held as unresolved, naming the ledger it cannot tie to.

Docs: none — the affected inputs are always supplied by the production callers; this closes the case where a future or narrowed caller omits them.
