'use client'

import { setProductTags } from '@/app/actions/product-taxonomy'

import { Box } from './box'
import { SaveStatus, TAXONOMY_READ_ONLY, useInstantSave } from './instant-save'
import { TickList } from './tick-list'

/** The product's tags in the webshop, saved at once. */
export function ProductTags({ productId, tags, selected, readOnly }: { productId: string; tags: readonly { id: string; name: string }[]; selected: string[]; readOnly: boolean }) {
  const { save, error, status } = useInstantSave()
  const name = (id: string) => tags.find((tag) => tag.id === id)?.name ?? id
  const toggle = (id: string, add: boolean) => save(
    () => setProductTags(productId, add ? [...selected, id] : selected.filter((each) => each !== id), selected),
    `${name(id)} ${add ? 'added' : 'removed'}.`,
    `${name(id)} was not ${add ? 'added' : 'removed'}, because the last change was still being saved. It can be chosen again.`,
  )
  return (
    <Box id="tags" title="Tags" count={selected.length} defaultOpen={false} notes={error ? ['refused'] : []}>
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{readOnly ? TAXONOMY_READ_ONLY : 'A tick is saved at once.'}</p>
        {readOnly ? (
          selected.length === 0 ? <p className="text-sm text-muted-foreground">No tags.</p> : <ul>{selected.map((id) => <li key={id} className="text-sm">{name(id)}</li>)}</ul>
        ) : tags.length === 0 ? <p className="text-sm text-muted-foreground">There are no tags yet.</p> : <TickList label="Search tags" items={tags} selected={selected} onToggle={toggle} />}
        <SaveStatus status={status} error={error} />
      </div>
    </Box>
  )
}
