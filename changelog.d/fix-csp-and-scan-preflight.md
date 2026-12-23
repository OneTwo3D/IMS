### Content-Security-Policy enforced by default; scanning on for new installs (security)

- **Changes behaviour on upgrade:** the Content-Security-Policy is now enforced unless `CSP_MODE` is `report-only` or `off`. An install that does not set `CSP_MODE` moves from report-only to enforced. To keep the old behaviour, set `CSP_MODE=report-only` before deploying.
- The production preflight now warns when the policy is not enforced, and its warning for disabled upload scanning says that uploaded files are stored unscanned. Both are warnings; neither blocks a deploy.
- Browser error tracking can be configured at runtime (`NEXT_PUBLIC_SENTRY_DSN` in the environment), so a prebuilt container image no longer needs a rebuild for it. The policy's `connect-src` allows the origin of every configured DSN.
- The production env template for new installs turns upload malware scanning on, so the host must run `clamd` before the first deploy. Existing env files are not changed.
