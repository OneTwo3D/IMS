/** Which "<...>" is a real HTML tag, and removing it. Pure and import-free; shared by shop-name.ts and shop-description.ts. */

// Only real element names (and namespaced or hyphenated ones such as <o:p>), so that text like "Model <XL>" or "<5 mm" survives.
const TAG_NAMES =
  'a|abbr|acronym|address|article|aside|audio|b|bdi|bdo|big|blockquote|body|br|button|caption|center|cite|code|col|colgroup|data|dd|del|details|dfn|div|dl|dt|em|embed|fieldset|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|legend|li|link|main|mark|meta|nav|noscript|object|ol|option|p|param|picture|pre|q|rp|rt|ruby|s|samp|script|section|select|small|source|span|strike|strong|style|sub|summary|sup|svg|path|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|tt|u|ul|var|video|wbr|[a-z]+:[a-z]+|[a-z]+-[a-z-]+'

const ATTRIBUTES = `(?:[\\s/](?:[^<>"']|"[^"]*"|'[^']*')*)?`

/** A regular expression source matching one opening or closing tag of the given names. */
export function shopTagPattern(names: string = TAG_NAMES): string {
  return `</?(?:${names})${ATTRIBUTES}>`
}

/** Comments, script and style (with their contents) and every real tag, replaced by `filler`. */
export function removeShopMarkup(value: string, filler = ''): string {
  return value
    .replace(/<!--[\s\S]*?-->|<![a-z[][^>]*>/gi, '')
    .replace(new RegExp(`<(script|style)${ATTRIBUTES}>[\\s\\S]*?(?:</\\1\\s*>|$)`, 'gi'), filler)
    // A tag between two letters is an inline tag inside a word: nothing is put in its place.
    .replace(new RegExp(shopTagPattern('a|abbr|b|big|em|font|i|mark|s|small|span|strong|sub|sup|u'), 'gi'), '')
    .replace(new RegExp(shopTagPattern(), 'gi'), filler)
}
