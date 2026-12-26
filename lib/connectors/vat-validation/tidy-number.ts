/** A number as it is checked and sent, and as a reply's is compared: without spaces, dots and dashes, in upper case. No imports: pure code reads it. */
export const tidyNumber = (number: string | null) => (number ?? '').replace(/[\s.\p{Pd}]/gu, '').toUpperCase()
