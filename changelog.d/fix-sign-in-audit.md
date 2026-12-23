### Sign-in records and consistent password resets (security)

- Web sign-ins are now recorded in the Activity log (`auth` tag): successful and refused password, passkey and authenticator-code sign-ins, rate-limited attempts and failed re-authentication, with the method and client address. No password, code or token is recorded, and repeated refusals are bounded.
- **Settings > Users** now shows each user's last completed sign-in.
- An administrator setting a new password, and changing your own password, now behave like the emailed reset: passkeys and unused reset links are removed and existing sessions end.
