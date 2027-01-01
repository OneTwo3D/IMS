/** A picture's alt text (or a download's title) as it may be stored: one line of at most 500 characters. Cut between characters, not between the two halves of one. */
export function cleanAlt(alt: string | null | undefined): string {
  const cleaned = alt?.replace(/[\s\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim() ?? ''
  return /^[\s\S]{0,500}/u.exec(cleaned)![0]
}
