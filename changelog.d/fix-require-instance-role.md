### An instance that does not declare IMS_INSTANCE_ROLE now fails closed (ops, Xero)

- **UPGRADE NOTE: set `IMS_INSTANCE_ROLE` in every environment's env file before deploying this release.** Production hosts set `IMS_INSTANCE_ROLE=production`; stage, development and the e2e rig set `stage`, `development` or `e2e`. A container deploy (`deploy.sh`, `rollback.sh`) refuses to start a release whose `ims.env` lacks it or names an unknown role. Verify with `npm run preflight:production` first: the `instance-role` check must report pass.
- `INSTANCE_ROLE_DECLARATION_REQUIRED` is now `true`: an undeclared instance is treated as non-production.
- The production preflight `instance-role` check now FAILS when `IMS_INSTANCE_ROLE` is absent (it only warned before).
- The Xero tenant guard decides "non-production" from the instance declaration (`instanceIsNonProduction` with a required declaration) instead of reading `NODE_ENV`/`E2E_TEST_MODE` itself, so an undeclared production-shaped copy must name a tenant control. The refusal text now names `IMS_INSTANCE_ROLE=production`.
- `deploy/host/ims.env.template`, `.env.example`, the stage/e2e systemd units, the Playwright config and the CI preflight/e2e jobs declare the role.

Docs: `docs/installation.md` environment table and `deploy/README.md` updated.
