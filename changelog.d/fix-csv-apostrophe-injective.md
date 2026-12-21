### CSV export formula guard no longer confuses two different values (exports)
- The formula guard prefixes an apostrophe to text starting with `=`, `+`, `-`, `@`, tab or carriage return. Stored text that already began with an apostrophe followed by such a character (for example `'=x`) exported identically to the unquoted value (`=x`). It now gets one extra apostrophe (`''=x`), so every stored value has a distinct exported form. Plain text, numbers and apostrophes not followed by those characters are unchanged; the product CSV round-trip still recognises untouched cells.

Docs: updated help-docs/products.md (the guard and the extra apostrophe).
