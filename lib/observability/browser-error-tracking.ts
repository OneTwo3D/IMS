// Where the BROWSER error-tracking settings come from.
//
// `next build` replaces every literal process-env read of a NEXT_PUBLIC variable with its build-time value. The
// container image is built without a DSN, so those expressions are empty there whatever the container's
// environment says. The server therefore reads the same variables at runtime through an `env` object
// (which the build does not rewrite) and publishes them as data attributes on <html>; the browser SDK
// prefers them and falls back to the build-time values.

export type BrowserErrorTrackingSettings = {
  dsn?: string
  environment?: string
  release?: string
}

type Env = Record<string, string | undefined>

const present = (value: string | undefined): string | undefined => value?.trim() || undefined

/** The settings in the server process's environment now. */
export function readRuntimeBrowserErrorTracking(env: Env = process.env): BrowserErrorTrackingSettings {
  return {
    dsn: present(env.NEXT_PUBLIC_SENTRY_DSN),
    environment: present(env.NEXT_PUBLIC_SENTRY_ENVIRONMENT),
    release: present(env.NEXT_PUBLIC_SENTRY_RELEASE),
  }
}

/** The settings `next build` wrote into the bundle. Each expression must stay a literal process-env read. */
export function readBuildTimeBrowserErrorTracking(): BrowserErrorTrackingSettings {
  return {
    dsn: present(process.env.NEXT_PUBLIC_SENTRY_DSN),
    environment: present(process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT),
    release: present(process.env.NEXT_PUBLIC_SENTRY_RELEASE),
  }
}

/** Attributes for <html>. Nothing is published unless a browser DSN is set. */
export function errorTrackingHtmlAttributes(settings: BrowserErrorTrackingSettings): Record<string, string> {
  if (!settings.dsn) return {}
  return {
    'data-error-tracking-dsn': settings.dsn,
    ...(settings.environment ? { 'data-error-tracking-environment': settings.environment } : {}),
    ...(settings.release ? { 'data-error-tracking-release': settings.release } : {}),
  }
}

/** Browser side: `dataset` is `document.documentElement.dataset`. */
export function resolveBrowserErrorTracking(
  dataset: Env,
  build: BrowserErrorTrackingSettings,
): BrowserErrorTrackingSettings {
  return {
    dsn: present(dataset.errorTrackingDsn) ?? build.dsn,
    environment: present(dataset.errorTrackingEnvironment) ?? build.environment,
    release: present(dataset.errorTrackingRelease) ?? build.release,
  }
}
