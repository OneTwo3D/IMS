### Optional PIN per scanner
- **Settings > Scanners** has a new per-scanner switch, **Ask for a PIN** (on by default). Off: the scanner never asks for a PIN and acts with the pairing user's current role, capped as before (at most Warehouse), so anyone holding it can book and scrap stock in that user's name. Revocation, deactivation, force logout and rate limits are unchanged.
- Only an administrator with a recent sign-in can change it; the change is written to the Activity log with the old and new value.
- Migration (expand-only): `mobile_devices.require_pin`.
- Docs: help-docs/settings.md, help-docs/user-management.md.
