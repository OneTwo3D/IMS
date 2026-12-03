### Producer census: transport scans no longer miss unreadable options, name variants, aliases or unscanned files (tooling)
- The Mintsoft and WooCommerce transport scans now treat a transport call whose options they cannot read (variable, spread, conditional, call result, non-constant `connectorName`, opaque `.apply` array) as unknown instead of as no call; Mintsoft unknowns are red, WooCommerce unknown writes are red.
- Connector names match the way the runtime grant does (trimmed, case-insensitive, same-file constants, shorthand, quoted keys), a `*.mintsoft.co.uk` or `wp-json` URL counts whatever name the caller used, `satisfies` is unwrapped, and `.call` / `.apply` / `Reflect.apply` are followed.
- The WooCommerce scan now sees calls made through an alias or a parenthesised `(deps.fetchImpl ?? connectorFetch)(...)` (the reconciliation read port, the Aelia rates read, the incumbents probe); all three are reads.
- A non-transport helper handed a Mintsoft connector name gets its own message; class methods are named `Class.method`; the scans also read `prisma/`, `deploy/`, repository-root files and `.mjs`/`.js`/`.cjs` files.
- No existing site was newly flagged.
