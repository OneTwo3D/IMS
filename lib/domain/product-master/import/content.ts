import { decodeHtmlEntities } from '@/lib/products/category-name'

/**
 * WHAT THE SHOP'S TEXT BECOMES ON THE WAY IN, apart from the sanitiser (copy/sanitise.ts): players and frames become their address, a slug becomes one the IMS takes, and a person is told
 * what the sanitiser would leave out. Product text is data, never an instruction.
 */

/** Besides the shop's own media: where an embedded video may point. */
const VIDEO_HOSTS = ['youtube.com', 'www.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be', 'vimeo.com', 'www.vimeo.com', 'player.vimeo.com']

/** `<video>`, `<iframe>`, `[video]` and `[embed]`. Bounded, so that a `<` without a `>` does not make the search quadratic. */
const EMBED = /<(video|iframe)(?![a-z0-9_-])[^>]{0,4000}>|\[(video|embed)(?![A-Za-z0-9_-])[^\]]{0,4000}\]/gi
const ADDRESS_ATTRIBUTE = /\s(?:src|mp4|webm|ogv|m4v)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>\]]+))/i

const escapeText = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const attributeValue = (text: string) => {
  const found = ADDRESS_ATTRIBUTE.exec(text)
  return found ? (found[1] ?? found[2] ?? found[3] ?? '') : ''
}

/** The address of the link inside, where there is exactly one. */
function onlyLink(inner: string): string {
  const links = inner.match(/<a(?![a-z0-9_-])[^>]{0,4000}>/gi) ?? []
  const found = links.length === 1 ? /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(links[0]!) : null
  return found?.[1] ?? found?.[2] ?? found?.[3] ?? ''
}

function embeddable(address: string, shopHosts: readonly string[]): boolean {
  try {
    const url = new URL(address)
    return url.protocol === 'https:' && !url.username && !url.password && (shopHosts.includes(url.hostname) || VIDEO_HOSTS.includes(url.hostname))
  } catch {
    return false
  }
}

/**
 * Every player, frame and video shortcode replaced by a paragraph holding only its address (WordPress makes a player of such a line again). One whose address is not https, or neither the shop's
 * own media nor YouTube nor Vimeo, is left out. `kept` and `leftOut` list the addresses without their query.
 */
export function replaceEmbeds(html: string, shopHosts: readonly string[]): { html: string; kept: string[]; leftOut: string[] } {
  const lower = html.toLowerCase()
  const kept: string[] = []
  const leftOut: string[] = []
  const out: string[] = []
  let from = 0
  EMBED.lastIndex = 0
  for (let match = EMBED.exec(html); match; match = EMBED.exec(html)) {
    const [opening, tag, shortcode] = match
    // A shortcode is recognised by its name as written; `[Video]` is text.
    if (shortcode !== undefined && shortcode !== shortcode.toLowerCase()) continue
    const start = match.index
    let end = start + opening.length
    let inner = ''
    if (!/\/\s*[>\]]$/.test(opening)) {
      const closing = tag !== undefined ? `</${tag.toLowerCase()}` : `[/${shortcode}]`
      const at = lower.indexOf(closing, end)
      if (at !== -1) {
        const close = tag !== undefined ? html.indexOf('>', at) : at + closing.length - 1
        if (close !== -1) {
          inner = html.slice(end, at)
          end = close + 1
        }
      }
    }
    let address = attributeValue(opening)
    if (!address && inner) address = shortcode === 'embed' ? inner.trim() : attributeValue(/<source[^>]{0,4000}>/i.exec(inner)?.[0] ?? '')
    // WordPress saves its player as HTML: a video without a source, around one link to the file.
    if (!address && tag?.toLowerCase() === 'video') address = onlyLink(inner)
    address = decodeHtmlEntities(address).trim()
    if (address.startsWith('//')) address = `https:${address}`
    const shown = address.split(/[?#]/)[0]!.slice(0, 300)
    out.push(html.slice(from, start))
    if (embeddable(address, shopHosts)) {
      out.push(`<p>${escapeText(address)}</p>`)
      kept.push(shown)
    } else {
      leftOut.push(shown || '(no address)')
    }
    from = end
    EMBED.lastIndex = end
  }
  out.push(html.slice(from))
  // wms-connector-boundary-ok: 2026-12-28: joins pieces of a product description from the shop; it cannot spell a connector id by construction
  return { html: out.join(''), kept, leftOut }
}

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

const BLOCK_TAGS = /<\/?(?:address|article|aside|blockquote|br|caption|center|dd|details|div|dl|dt|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?![a-z0-9_-])[^>]{0,4000}>/gi
/** What the sanitiser writes, and what it writes as one of those: a difference in their number is its own bookkeeping, not a loss. `div` and `span` carry nothing a reader sees. */
const KNOWN = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'a', 'table', 'caption', 'thead', 'tbody', 'tr', 'th', 'td', 'br', 'img', 'pre', 'code', 'blockquote', 'sup', 'sub', 'del', 'hr', 'figcaption', 'div', 'span'])

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
function words(html: string): string[] {
  const text = withoutComments(html)
    .replace(/<(script|style)(?![a-z0-9_-])[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(BLOCK_TAGS, ' ')
    .replace(/<[a-z/!?][^>]{0,4000}>/gi, '')
  return decodeHtmlEntities(text).split(/[\s\u00a0]+/).filter(Boolean)
}
function addresses(html: string, tag: string, attribute: string): string[] {
  const pattern = new RegExp(`<${tag}(?![a-z0-9_-])[^>]{0,4000}?\\s${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'gi')
  return [...withoutComments(html).matchAll(pattern)].map((match) => decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '').trim().replace(/^https:(?=\/\/)/i, '').replaceAll(' ', '%20'))
}
function tagCounts(html: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const match of withoutComments(html).matchAll(/<([a-z][a-z0-9:-]*)/gi)) {
    const name = match[1]!.toLowerCase()
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return counts
}
/** What is in `before` more often than in `after`. */
function missing(before: readonly string[], after: readonly string[]): string[] {
  const left = new Map<string, number>()
  for (const item of after) left.set(item, (left.get(item) ?? 0) + 1)
  return before.filter((item) => {
    const count = left.get(item) ?? 0
    if (count === 0) return true
    left.set(item, count - 1)
    return false
  })
}

/**
 * What a reader would no longer find after sanitising: words, link and picture addresses, and tags of other kinds. `shortcodes` are the names that are removed (their brackets are listed on their
 * own, not as lost words). Null where nothing of that is lost. Styles, classes and other attributes are not listed: the sanitiser keeps none of them.
 */
export function lossesOf(input: string, output: string, shortcodes: readonly string[] = []): string | null {
  const names = shortcodes.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const source = names ? input.replace(new RegExp(`\\[/?(?:${names})(?![A-Za-z0-9_-])[^\\]]{0,4000}\\]`, 'g'), '') : input
  const lost: string[] = []
  const text = missing(words(source), words(output))
  if (text.length > 0) lost.push(`text (${text.length} words): ${text.join(' ').slice(0, 300)}`)
  for (const [what, tag, attribute] of [['links', 'a', 'href'], ['pictures', 'img', 'src']] as const) {
    const gone = missing(addresses(source, tag, attribute), addresses(output, tag, attribute))
    if (gone.length > 0) lost.push(`${what}: ${gone.map((address) => address.split(/[?#]/)[0] || '#').slice(0, 10).join(' ')}${gone.length > 10 ? ` and ${gone.length - 10} more` : ''}`)
  }
  const tags = [...tagCounts(source)].filter(([name]) => !KNOWN.has(name)).map(([name, count]) => `${name} x${count}`)
  if (tags.length > 0) lost.push(`tags: ${tags.join(', ')}`)
  return lost.length > 0 ? lost.join('; ') : null
}
