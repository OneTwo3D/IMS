/** The English name of a two-letter order language ("de" is "German"); the code itself where there is none. Safe in the browser. */
export function orderLanguageName(language: string | null | undefined): string {
  if (!language) return 'unknown language'
  try {
    return new Intl.DisplayNames(['en-GB'], { type: 'language' }).of(language) ?? language
  } catch {
    return language
  }
}
