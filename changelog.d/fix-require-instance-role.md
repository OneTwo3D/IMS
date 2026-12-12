### An instance that does not declare IMS_INSTANCE_ROLE now fails closed (ops, Xero)

- **UPGRADE NOTE: every instance must set `IMS_INSTANCE_ROLE` in its env file before upgrading to this release.** Production hosts set `IMS_INSTANCE_ROLE=production`; stage, development and the e2e rig set `stage`, `development` or `e2e`. A container deploy (`deploy.sh`, `rollback.sh`) refuses to start a release whose `ims.env` lacks it or names an unknown role, and any other instance without it is treated as non-production.
- **Non-production instances also need a Xero tenant control:** one of `XERO_ALLOWED_TENANT_IDS`, `XERO_BLOCKED_TENANT_IDS` or `XERO_REQUIRE_DEMO_ORG=true`, otherwise the instance refuses to connect to Xero or use a stored token.
- **`npm run preflight:production` is production-only.** Its `instance-role` check passes only for `IMS_INSTANCE_ROLE=production` and fails on any other role by design; run it on production hosts only.
- **On container installs check the role first:** `grep IMS_INSTANCE_ROLE /etc/ims/ims.env` must print the role for that instance.
- `INSTANCE_ROLE_DECLARATION_REQUIRED` is now `true`: an undeclared instance is treated as non-production.
- The production preflight `instance-role` check now FAILS when `IMS_INSTANCE_ROLE` is absent (it only warned before).
- The Xero tenant guard decides "non-production" from the instance declaration (`instanceIsNonProduction` with a required declaration) instead of reading `NODE_ENV`/`E2E_TEST_MODE` itself, so an undeclared production-shaped copy must name a tenant control. The refusal text now names `IMS_INSTANCE_ROLE=production`.
- `deploy/host/ims.env.template`, `.env.example`, the stage/e2e systemd units, the Playwright config and the CI preflight/e2e jobs declare the role.

Docs: `docs/installation.md` environment table and `deploy/README.md` updated.
