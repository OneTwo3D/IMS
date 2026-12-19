### Spring Global tracking is written with the provider AST resolves, and the AST email trigger is documented

- With **Map couriers to tracking providers** on, the two Spring Global couriers are now written as `usps`, not `spring_global`. The store's Advanced Shipment Tracking has no `spring_global` provider (it lists that name under USPS), so the old plugin's tracking items carried `usps`, and the unresolved slug would have shown no provider or link. The other mapped slugs (Royal Mail, Parcelforce, Evri, DHL Express, UPS, FedEx) were checked against the live provider table and are unchanged. The setting is still off by default, so nothing changes until it is ticked.
- Documents, from reading the AST Pro code, that its despatch email is sent on the order's move to completed, not when tracking is written. IMS writes the tracking first and then completes the order, so no switch to AST's own tracking route was needed. A real stage order still confirms the email.

Docs: `help-docs/woocommerce.md` (Tracking provider mapping) and `docs/todo/woo-mintsoft-plugin-parity-gap.md` (G5 findings).
