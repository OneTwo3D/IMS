/**
 * WHO A RESUMED ERASURE WILL AND WILL NOT ERASE, for the Anonymise dialog and the pending-erasure panel (pure: no database).
 *
 * A person erasure that stopped partway is resumed from its SAVED list. Three other kinds of record take part in what the operator is asked to confirm:
 *   spared   excluded by a manager: never erased by this request (listed so it is not mistaken for a record that will go).
 *   held     held back because it shares a mailbox with a spared record: not erased, not sent to the storefront.
 *   joined   a live record that has joined the person since the request was saved (an alias imported meanwhile): the resume erases it FIRST, so the operator must see it.
 * The resume decides for itself (cluster-erasure.ts appendNewMembers). The caller passes what the resume WOULD do (previewResumeGrowth, the same read-only walk with the same spared-record
 * walls): `joinedIds` are the records it would erase, `heldIds` the records it holds back (saved on an earlier click, or found now). A joined record that shares a mailbox with a spared
 * one is therefore listed under held, never under joined, and the dialog's count never includes it.
 */
import { savedHeldIds } from './spared-identity'

export type ResumePerson = { label: string; erased: boolean }
export type ResumeMember = { id: string; label: string }
/** `resumableHere`: the record whose page is open is on the request's saved list, so Anonymise there resumes it. A spared or joined record is not: the request is resumed from one of the records it lists. */
export type ResumeLists = { toErase: ResumeMember[]; joined: ResumeMember[]; spared: ResumeMember[]; held: ResumeMember[]; resumableHere: boolean }

export function buildResumeLists(input: {
  memberIds: readonly string[]
  excludedMemberIds: readonly string[]
  memberIdentityKeys: unknown
  /** The live records the resume would erase that joined since the request was saved (previewResumeGrowth). */
  joinedIds: readonly string[]
  /** The records the resume holds back beyond those already saved as held (previewResumeGrowth). */
  heldIds?: readonly string[]
  /** The record whose page is open. */
  currentId: string
  people: ReadonlyMap<string, ResumePerson>
}): ResumeLists {
  const live = (id: string): ResumeMember | null => {
    const p = input.people.get(id)
    return p && !p.erased ? { id, label: p.label } : null
  }
  const pick = (ids: readonly string[]): ResumeMember[] => ids.map(live).filter((m): m is ResumeMember => m !== null)
  const saved = new Set(input.memberIds)
  const spared = new Set(input.excludedMemberIds)
  const heldIds = [...new Set([...savedHeldIds(input.memberIdentityKeys), ...(input.heldIds ?? [])])].filter((id) => !saved.has(id) && !spared.has(id))
  const held = new Set(heldIds)
  const joinedIds = input.joinedIds.filter((id) => !saved.has(id) && !spared.has(id) && !held.has(id))
  return { toErase: pick(input.memberIds), joined: pick(joinedIds), spared: pick(input.excludedMemberIds), held: pick(heldIds), resumableHere: input.memberIds.includes(input.currentId) && live(input.currentId) !== null }
}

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
