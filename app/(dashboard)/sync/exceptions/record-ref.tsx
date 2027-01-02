import Link from 'next/link'
import { recordKey, type RecordLinks } from '@/lib/domain/sync/record-links'

/** The plain-text name of a record, for sentences (dialog titles, messages). Falls back to the stored reference. */
export function recordName(links: RecordLinks | undefined, type: string, id: string): string {
  return links?.[recordKey(type, id)]?.label ?? `${type}/${id}`
}

/** A record named by its number and linked to its page, or the stored reference when there is nothing to link. */
export function RecordRefLink({ links, type, id }: { links: RecordLinks | undefined; type: string; id: string }) {
  const link = links?.[recordKey(type, id)]
  if (!link) return <span className="font-mono [overflow-wrap:anywhere]">{type}/{id}</span>
  return link.href ? <Link className="underline underline-offset-2" href={link.href}>{link.label}</Link> : <span>{link.label}</span>
}
