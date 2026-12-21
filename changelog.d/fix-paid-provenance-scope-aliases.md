### Paid-provenance reader census scope follows variable aliases and explicit-extension dynamic imports (accounting tests)
- The census scope walk now treats `export const findReversed = detectPaymentReversals` (identifier or member-access initializer) as a reference, so callers of the alias are scanned. A dynamic `import('./reversals.mjs')` with an explicit extension now resolves instead of dropping the edge. Test-only change.

Docs: none — test tooling only; no operator-visible behaviour.
