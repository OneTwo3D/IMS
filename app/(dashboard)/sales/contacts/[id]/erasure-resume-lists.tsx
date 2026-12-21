import type { ResumeLists } from '@/lib/domain/erasure/resume-preview-state'

/**
 * What the resumed erasure of this person will do, record by record (shown in the Anonymise dialog when an erasure request is already open): the records that WILL be anonymised
 * (the saved ones still live, and the ones that joined the person since the request was saved), and the records that will NOT (spared, held back).
 */
export function ErasureResumeLists({ lists, currentId }: { lists: ResumeLists; currentId: string }) {
  const item = (m: { id: string; label: string }, note?: string) => (
    <li key={m.id}>{m.label}{m.id === currentId ? <span className="text-muted-foreground"> (this record)</span> : null}{note ? <span className="text-muted-foreground"> ({note})</span> : null}</li>
  )
  const willErase = lists.toErase.length + lists.joined.length
  return (
    <div role="note" className="space-y-2 rounded-md border border-destructive/40 p-3" data-testid="gdpr-resume-lists">
      {lists.resumableHere
        ? <p className="text-sm font-medium text-destructive">An erasure of this person is already in progress. Anonymise resumes it: {willErase} record{willErase === 1 ? '' : 's'} will be anonymised.</p>
        : <p className="text-sm font-medium text-destructive" data-testid="gdpr-resume-elsewhere">An erasure of this person is already in progress, but this record is not on its list (it was spared, or joined the person after the request was saved), so Anonymise is not offered here. Open one of the records listed below to resume it.</p>}
      {willErase > 0 && (
        <ul className="list-disc pl-5 text-sm" data-testid="gdpr-resume-erase">
          {lists.toErase.map((m) => item(m))}
          {lists.joined.map((m) => item(m, 'joined this person after the erasure was requested'))}
        </ul>
      )}
      {lists.joined.length > 0 && (
        <p className="text-xs text-muted-foreground">Records that joined are erased first when the request is resumed. A new record that shares a mailbox with a spared record is not listed here: it is held back (see below) and reported when the erasure finishes.</p>
      )}
      {lists.spared.length > 0 && (
        <div>
          <p className="text-sm font-medium">Spared (excluded by a manager), NOT anonymised:</p>
          <ul className="list-disc pl-5 text-sm" data-testid="gdpr-resume-spared">{lists.spared.map((m) => item(m))}</ul>
        </div>
      )}
      {lists.held.length > 0 && (
        <div>
          <p className="text-sm font-medium">Held back (same mailbox as a spared record), NOT anonymised:</p>
          <ul className="list-disc pl-5 text-sm" data-testid="gdpr-resume-held">{lists.held.map((m) => item(m))}</ul>
        </div>
      )}
    </div>
  )
}
