### Pair handheld scanners and sign in with a PIN
- New `/api/mobile/v1` foundation for the scanner app: a paired device presents a bearer token (random 256-bit, only its SHA-256 stored) and acts as a Warehouse user under the person who paired it; the same server actions and permission checks as the web UI apply. The whole API answers 404 until the new `mobile_api_enabled` switch is turned on (default off).
- New **Settings > Scanners** page: pair a scanner with a one-time QR/code (10 minutes), revoke scanners, and set your scanner PIN. PIN sign-in on a scanner you paired lifts it to your own role for 30 minutes of use. Pairing and PIN sign-in are rate limited; the token, code and PIN are never logged or returned again.
- Migration (expand-only): `mobile_devices` table and `users.mobile_pin_hash`.
- Docs: help-docs/settings.md, help-docs/user-management.md.
