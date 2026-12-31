/** A slug as the IMS takes it (a-z, 0-9, hyphens, at most 200), from the shop's, which may hold other letters percent-encoded or underscores. */
export function slugFrom(text: string): string {
  let decoded = text
  try {
    decoded = decodeURIComponent(text)
  } catch {
    // Not percent-encoded after all.
  }
  return decoded
    .toLowerCase()
    .replaceAll('ß', 'ss').replaceAll('æ', 'ae').replaceAll('œ', 'oe').replaceAll('ø', 'o')
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 200)
    .replace(/^-+|-+$/g, '')
}
