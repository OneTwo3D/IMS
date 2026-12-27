### The secret scan reads every commit of a pull request (CI)

- The required `Gitleaks` check read only the first 30 commits of a pull request, because the action it used fetches one page of the commit list. Later commits passed unscanned. It now runs gitleaks directly over the whole range from base to head, and fails if either end is missing.
- The scanner is a pinned release with a checked checksum, and matches are never printed in the public log.
- The full history of `development` and of the 16 longer pull requests merged so far was scanned once: no real secret was found.
