import type { ShopLocale } from '../copy/types'

/**
 * THE HARD CHECKS OF A PRODUCT'S SEARCH FIELDS, asked before an approval (editor.ts). A `block` finding refuses the approval, a `warn` does not. NOT BUILT YET: this has the signature the
 * checks will have and answers no findings.
 */
export type SeoSubject = { kind: 'product' | 'category' | 'brand'; id: string }
export type SeoFinding = {
  code: 'title_missing' | 'title_duplicate' | 'title_too_long' | 'description_missing' | 'description_duplicate' | 'description_length' | 'alt_missing' | 'no_internal_link' | 'canonical_invalid'
  severity: 'block' | 'warn'
  detail: string
}

export async function checkSeo(subject: SeoSubject, locale: ShopLocale): Promise<SeoFinding[]> {
  void subject
  void locale
  return []
}
