'use client'

import { useEffect } from 'react'
import { errorReference } from '@/lib/ui/route-error'

/**
 * Last-resort fallback when the root layout itself fails. It replaces the whole document, so it renders its own
 * html/body with inline styles (the app stylesheet and providers are not available) and uses no router.
 */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const reference = errorReference(error)
  useEffect(() => {
    console.error('Global error', reference ?? '(no digest)', error)
  }, [error, reference])

  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', padding: 0 }}>
        <div role="alert" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 32, textAlign: 'center' }}>
          <h1 style={{ fontSize: 20, padding: 0 }}>One Two Inventory could not load</h1>
          <p style={{ maxWidth: 420, fontSize: 14, color: '#666', padding: 0 }}>
            An unexpected error occurred. Try again, or go back to the dashboard. If it keeps happening, quote the reference below to support.
          </p>
          {reference ? <p style={{ fontSize: 12, color: '#666', padding: 0 }}>Reference: <code>{reference}</code></p> : null}
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" onClick={() => reset()} style={{ padding: '8px 16px', fontSize: 14, borderRadius: 6, border: 0, background: '#111', color: '#fff', cursor: 'pointer' }}>
              Try again
            </button>
            {/* A full-document navigation on purpose: the router and providers may be what failed. */}
            <a href="/dashboard" style={{ padding: '8px 16px', fontSize: 14, borderRadius: 6, border: '1px solid #ccc', color: '#111', textDecoration: 'none' }}>
              Back to dashboard
            </a>
          </div>
        </div>
      </body>
    </html>
  )
}
