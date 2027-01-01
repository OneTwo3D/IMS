/**
 * Parameters that are not passed on: the first three choose how the list is shown and `create` opens the new-product
 * dialog, none of which decide which products are in it, and
 * `template` would make the export return an empty template file.
 */
const VIEW_PARAMS = new Set(['page', 'sort', 'dir', 'create', 'template'])

/**
 * "Export CSV" for the list as it is filtered. Every other parameter of the list's URL is passed on, so a filter added to the
 * list needs nothing here. No imports: this file is used by browser code.
 */
export function productExportHref(listParams: Record<string, string | undefined>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(listParams)) {
    if (value && !VIEW_PARAMS.has(key)) params.set(key, value)
  }
  const query = params.toString()
  return query ? `/api/export/products?${query}` : '/api/export/products'
}
