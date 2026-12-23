'use client'

import { usePersonalDataExportAllowed } from '@/components/export/personal-data-export-context'
import { PersonalDataDownload } from '@/components/export/personal-data-download'
import { personalDataExportName } from '@/lib/security/personal-data-export'

/**
 * A CSV download link. A plain link for an export without customer personal data; otherwise hidden from roles that may not export
 * it, and fetched so that the sign-in prompt can be shown.
 */
export function ExportLink({ href, className, children }: { href: string; className?: string; children: React.ReactNode }) {
  const name = personalDataExportName(href)
  const allowed = usePersonalDataExportAllowed(name)
  if (!name) return <a href={href} className={className}>{children}</a>
  if (!allowed) return null
  return (
    <PersonalDataDownload url={href}>
      {({ start, busy }) => (
        <a
          href={href}
          className={className}
          aria-busy={busy}
          onClick={(event) => {
            event.preventDefault()
            if (!busy) start()
          }}
        >
          {children}
        </a>
      )}
    </PersonalDataDownload>
  )
}
