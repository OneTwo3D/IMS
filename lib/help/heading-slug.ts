/**
 * Anchors for the headings of the help documents. Import-free: the help page (a client component) and the tests
 * both use it, so a link checked by a test lands where the page puts the heading.
 */

/** The GitHub form of a heading anchor: lower case, punctuation dropped, each space a hyphen. */
export function headingSlug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-')
}

type Node = { type: string; value?: string; children?: Node[]; data?: { hProperties?: Record<string, unknown> } }

const textOf = (node: Node): string =>
  // wms-connector-boundary-ok: 2027-01-02: joins the text of a parsed document node at run time; there is no literal here, so it cannot spell a connector id
  node.value ?? (node.children ?? []).map(textOf).join('')

/**
 * A remark plugin that gives every heading its anchor (a repeated heading gets -1, -2 and so on) and every table
 * a name of its own, taken from the heading above it.
 */
export function remarkHeadingIds() {
  return (tree: Node) => {
    const seen = new Map<string, number>()
    const tables = new Map<string, number>()
    let heading = ''
    const annotate = (node: Node, properties: Record<string, unknown>) => {
      node.data = { ...node.data, hProperties: { ...node.data?.hProperties, ...properties } }
    }
    const walk = (node: Node) => {
      if (node.type === 'heading') {
        heading = textOf(node).trim()
        const base = headingSlug(heading)
        const count = seen.get(base) ?? 0
        seen.set(base, count + 1)
        annotate(node, { id: count ? `${base}-${count}` : base })
        return
      }
      if (node.type === 'table') {
        const name = heading ? `Table: ${heading}` : 'Table'
        const count = (tables.get(name) ?? 0) + 1
        tables.set(name, count)
        annotate(node, { 'aria-label': count > 1 ? `${name} (${count})` : name })
        return
      }
      node.children?.forEach(walk)
    }
    walk(tree)
  }
}
