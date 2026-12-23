import { NextResponse } from 'next/server'
import { logActivityPersisted } from '@/lib/activity-log'
import { requireApiFreshAuthSession, type AuthSession } from '@/lib/auth/session-gates'
import { hasPermission } from '@/lib/permissions'
import { personalDataExportName } from '@/lib/security/personal-data-export'

/**
 * The extra gate on an export that carries customer personal data: the export permission and a recent sign-in. Call it after the
 * route's own access check and BEFORE anything is read. Returns the refusal, or null (also for an export with no personal data).
 */
export function personalDataExportDenied(session: AuthSession, href: string): NextResponse | null {
  if (!personalDataExportName(href)) return null
  if (!hasPermission(session.user.role, 'export.personal_data')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const fresh = requireApiFreshAuthSession(session)
  return fresh instanceof NextResponse ? fresh : null
}

/**
 * Record who exported what and how many rows, once the rows are known and before they are sent. No record, no file: returns the
 * response to send instead of the data, or null. A no-op for an export with no personal data.
 */
export async function recordPersonalDataExport(session: AuthSession, href: string, rowCount: number): Promise<NextResponse | null> {
  const name = personalDataExportName(href)
  if (!name) return null
  const recorded = await logActivityPersisted({
    userId: session.user.id,
    entityType: 'SYSTEM',
    action: 'personal_data_exported',
    tag: 'security',
    // WARNING so the entry outlives routine activity under the default retention.
    level: 'WARNING',
    description: `Exported ${rowCount} rows of customer personal data (${name})`,
    metadata: { export: name, rowCount },
  })
  if (recorded) return null
  return NextResponse.json({ error: 'The export could not be recorded in the activity log, so nothing was downloaded. Try again.' }, { status: 500 })
}
