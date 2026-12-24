import { canonicalJson, sha256Hex } from '@/lib/first-load/snapshot'
import type { CompleteQuote } from './types'

/** SHA-256 (hex) of the quote without its trace, object keys sorted. */
export function quoteHash(quote: CompleteQuote): string {
  return sha256Hex(canonicalJson({ ...quote, trace: undefined }))
}
