/**
 * Anchors for the headings of the help documents. Import-free: the help page (a client component) and the tests
 * both use it, so a link checked by a test lands where the page puts the heading.
 */

/** The GitHub form of a heading anchor: lower case, punctuation dropped, each space a hyphen. */
export function headingSlug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-')
}

type Node = { type: string; value?: string; children?: Node[]; data?: { hProperties?: Record<string, unknown> } }

const textOf = (node: Node): string => node.value ?? (node.children ?? []).map(textOf).join('')

/** A remark plugin that gives every heading its anchor. A repeated heading gets -1, -2 and so on. */
export function remarkHeadingIds() {
  return (tree: Node) => {
    const seen = new Map<string, number>()
    const walk = (node: Node) => {
      if (node.type === 'heading') {
        const base = headingSlug(textOf(node))
        const count = seen.get(base) ?? 0
        seen.set(base, count + 1)
        node.data = { ...node.data, hProperties: { ...node.data?.hProperties, id: count ? `${base}-${count}` : base } }
        return
      }
      node.children?.forEach(walk)
    }
    walk(tree)
  }
}
