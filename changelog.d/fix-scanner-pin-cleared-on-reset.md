### A password reset also clears the scanner PIN (users, scanners)

- When an administrator sets a new password for another user, or a user resets their password through the e-mailed link, the scanner PIN and its wrong-try count are cleared and the user is signed out of any scanner. They set a new PIN on their Profile page. The administrator and the reset page say so when there was a PIN, and the Activity log records it. The reset revokes no scanner; as before, one the user paired themselves stops working when their password changes and has to be paired again.
- Changing your own password keeps the PIN.
