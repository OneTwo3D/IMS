### Scanner PINs lock after repeated wrong tries, and may not be dates (scanners)

- After 20 wrong PINs for a user since their last PIN sign-in or PIN set, that PIN is locked until the user sets a new one (Profile or Settings > Scanners, both say so). The scanner API answers `422 refused` with that message for a locked PIN, right or wrong. The lock is written to the Activity log as a warning. No scanner is revoked. The five-minute limits are unchanged.
- A new scanner PIN that reads as a date (6 or 8 digits) is refused. Existing PINs keep working.
