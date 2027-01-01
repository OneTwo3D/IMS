import * as Sentry from '@sentry/nextjs'

import { readBuildTimeBrowserErrorTracking, resolveBrowserErrorTracking } from '@/lib/observability/browser-error-tracking'
import { dataCollection } from '@/lib/observability/data-collection'
import { dropContentCapturingIntegrations } from '@/lib/observability/integrations'
import { scrubBreadcrumb, scrubEvent, scrubSpan } from '@/lib/observability/scrub'
import { startNavigation } from '@/lib/ui/navigation-progress'

// Browser error tracking (GlitchTip). Off unless NEXT_PUBLIC_SENTRY_DSN is set, at runtime (published on
// <html> by app/layout.tsx) or at build time. No Replay, no profiling, no feedback widget.
const settings = resolveBrowserErrorTracking(document.documentElement.dataset, readBuildTimeBrowserErrorTracking())
const dsn = settings.dsn

Sentry.init({
  dsn,
  enabled: Boolean(dsn),
  environment: settings.environment ?? 'dev',
  release: settings.release,
  tracesSampleRate: 0.05,
  dataCollection,
  // Breadcrumbs: navigation + fetch/xhr only. No DOM breadcrumbs (they record clicked elements' alt/title/
  // aria-label text, which holds user and product names); scrubBreadcrumb is an allowlist on top of this.
  integrations: (defaults) => [
    ...dropContentCapturingIntegrations(defaults).filter((i) => i.name !== 'Breadcrumbs'),
    Sentry.breadcrumbsIntegration({ dom: false, fetch: true, history: true, xhr: true, sentry: false }),
  ],
  beforeSend: scrubEvent,
  beforeSendTransaction: scrubEvent,
  // Streamed spans (default) bypass beforeSendTransaction; this is their scrubber.
  beforeSendSpan: scrubSpan,
  beforeBreadcrumb: scrubBreadcrumb,
})

export function onRouterTransitionStart(url: string, navigationType: 'push' | 'replace' | 'traverse') {
  Sentry.captureRouterTransitionStart(url, navigationType)
  startNavigation(url, window.location.href)
}
