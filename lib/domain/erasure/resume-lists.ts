/**
 * WHO A RESUMED ERASURE WILL AND WILL NOT ERASE, for the Anonymise dialog and the pending-erasure panel (pure: no database).
 *
 * A person erasure that stopped partway is resumed from its SAVED list. Three other kinds of record take part in what the operator is asked to confirm:
 *   spared   excluded by a manager: never erased by this request (listed so it is not mistaken for a record that will go).
 *   held     held back because it shares a mailbox with a spared record: not erased, not sent to the storefront.
 *   joined   a live record that has joined the person since the request was saved (an alias imported meanwhile): the resume erases it FIRST, so the operator must see it.
 * The resume decides for itself (cluster-erasure.ts appendNewMembers), so `joined` here is what the person's merged records show now, minus the three kinds above. A joined record
 * that shares a mailbox with a spared one is held back by the resume instead of erased; the dialog says so.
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
  /** The ids of the person's merged records as they are now. */
  clusterIds: readonly string[]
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
  const heldIds = savedHeldIds(input.memberIdentityKeys)
  const held = new Set(heldIds)
  const joinedIds = input.clusterIds.filter((id) => !saved.has(id) && !spared.has(id) && !held.has(id))
  return { toErase: pick(input.memberIds), joined: pick(joinedIds), spared: pick(input.excludedMemberIds), held: pick(heldIds), resumableHere: input.memberIds.includes(input.currentId) && live(input.currentId) !== null }
}
