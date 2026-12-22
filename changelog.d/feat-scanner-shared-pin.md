### Scanners: every internal user can sign in with their own PIN
- Any active internal user (every role except Supplier) with a scanner PIN can sign in on any paired scanner, chosen by name. The scanner then acts with that user's own current role, and what is done is recorded in their name. Before, only the PIN of the person who paired the scanner was accepted. Pairing and the "Ask for a PIN" switch stay with administrators.
- Scanner API: `GET /operator` lists who can sign in (id and name), and `POST /operator` takes an optional `userId`. Without it the PIN of the person who paired the scanner is checked, as before.
- Wrong PINs: 5 per scanner and 10 per user in five minutes. A successful sign-in no longer resets the count.
