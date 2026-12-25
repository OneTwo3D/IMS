### Replacing the authenticator needs the current code; backup secrets are fully masked (security)

- Replacing an active two-factor authenticator now needs a valid code from the current one, with the same replay protection and attempt limit as turning 2FA off. A recent sign-in alone is no longer enough. First-time setup is unchanged.
- The profile page has a new **Replace authenticator** button.
- Stored S3 and SFTP secrets are no longer partly sent to the browser: the Storage tab shows a fixed `****`, and saving it unchanged keeps the stored secret.
- A secret field that is only focused and left empty keeps its mask, so tabbing through the form no longer clears the stored secret.
