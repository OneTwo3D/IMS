/**
 * Client-safe half of resume-lists.ts: the types and the Anonymise gate the customer page's client component uses. No imports, so a client bundle never pulls in the
 * server-only modules resume-lists.ts reaches (spared-identity -> storefront API -> auth).
 */
export type ResumePerson = { label: string; erased: boolean }
export type ResumeMember = { id: string; label: string }
/** `resumableHere`: the record whose page is open is on the request's saved list, so Anonymise there resumes it. A spared or joined record is not: the request is resumed from one of the records it lists. */
export type ResumeLists = { toErase: ResumeMember[]; joined: ResumeMember[]; spared: ResumeMember[]; held: ResumeMember[]; resumableHere: boolean }

/** What the dialog knows of the resume preview. `none`: no erasure is open (a first-time Anonymise needs no preview). */
export type ResumePreviewState = { status: 'none' } | { status: 'loading' } | { status: 'error' } | { status: 'ready'; lists: ResumeLists }

/**
 * Whether Anonymise may be offered. While an erasure is open it is blocked until the FULL preview has loaded (a failed or pending preview never falls back to the page's lists, which have
 * no joined records: the resume could erase records the operator was never shown), and then only on a record the request lists.
 */
export function resumeAnonymiseAllowed(state: ResumePreviewState): boolean {
  if (state.status === 'none') return true
  if (state.status === 'ready') return state.lists.resumableHere
  return false
}
