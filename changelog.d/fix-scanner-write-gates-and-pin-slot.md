### Scanner fixes (mobile)

- A write-off whose reason is switched to "Adds stock" while it is being saved is now refused and books nothing, on the Goods in page and on the scanner.
- Downloading the scanner app takes the announced size and the file contents from one open file, so replacing a build of the same version mid-download no longer produces a broken download.
- A repeated scanner receipt is still acknowledged while the scanner API is switched off, but no longer runs allocation or store stock sync then.
- A successful scanner PIN sign-in gives back its own count against the wrong-PIN limits, not the newest one, so another attempt made at the same time keeps its full five minutes.
