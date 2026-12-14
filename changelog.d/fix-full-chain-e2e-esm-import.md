### Full-chain e2e harness no longer crashes at import (e2e)
- `playwright.full-chain.config.ts` marks `lib/**/*.mjs` as `build.external`, so Playwright's shared transform cache can no longer serve a tsx-built CJS copy of `database-url-schema.mjs` to a worker's ESM loader (`does not provide an export named 'pgConnectionConfig'`). No production code changed.
- Runbook: the rig `.env` needs `WC_WRITEBACK_ALLOWED_ORIGIN=https://stage.onetwo3d.co.uk` so the quiesce release can restore stage webhooks; added the import-crash gotcha.

Docs: docs/ops/full-chain-e2e-runbook.md updated.
