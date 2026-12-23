### Re-running the installer on an existing administrator ends their old access (installer)

- When `provision-instance` replaces the password of an account that already exists, it now does what an administrator's password reset does, in one transaction: ends that account's sessions, removes its passkeys and unused reset links, clears its scanner PIN and signs it out of scanners. Scanners which that account paired must be paired again.
