import type { PortRead, ProductMasterReadPort, Refused, WooProductRead, WooTermRead, WooTermsPage, WooTranslationGroup } from './read'

/**
 * ONE COMPLETE READ OF THE SHOP: every translation group, every term, and every product and variation of every group. The import decides from it and writes from it, so that a decision that is
 * taken over all products (which attributes are used for variations, what an attribute of a product's own is called) and what is written agree.
 *
 * `incomplete` says why the read is not whole. An incomplete read is listed like any other but cannot be applied.
 */
export type ShopSnapshot = {
  groups: WooTranslationGroup[]
  terms: WooTermRead[]
  refusedGroups: Refused[]
  refusedTerms: Refused[]
  attributes: NonNullable<WooTermsPage['attributes']>
  shortcodes: string[]
  products: Map<string, WooProductRead>
  /** Products and variations that could not be read, `gone` where the shop has no such product (any more). */
  failures: { externalId: string; gone: boolean; why: string }[]
  incomplete: string[]
}

/** After these, asking further is pointless. */
const HOPELESS = new Set(['not_configured', 'unauthorised', 'helper_too_old'])
/** So many products unreachable in a row end the reading. */
const UNREACHABLE_IN_A_ROW = 5
const MAX_PAGES = 10_000

/** A read that failed in a way that may pass is made again, this many times in all. */
const READ_TRIES = 3
export type Pause = (ms: number) => Promise<void>

async function patiently<T>(pause: Pause, read: () => Promise<PortRead<T>>): Promise<PortRead<T>> {
  for (let attempt = 1; ; attempt += 1) {
    const answer = await read()
    if (answer.ok || !answer.transient || attempt >= READ_TRIES) return answer
    await pause(1000 * attempt)
  }
}

/** Every page of a paged read: its rows, or why the list is not whole. Each row is counted once, by its id, so that a list that moved between two pages does not pass as whole. */
async function pages<P extends { pages: number; total: number; refused: Refused[] }, T>(
  what: string,
  read: (page: number) => Promise<PortRead<P>>,
  rowsOf: (page: P) => T[],
  idOf: (row: T) => string,
  snapshot: ShopSnapshot,
): Promise<{ rows: T[]; refused: Refused[]; first: P | null }> {
  const rows = new Map<string, T>()
  const refused: Refused[] = []
  let first: P | null = null
  for (let page = 1; page <= (first?.pages ?? 1) && page <= MAX_PAGES; page += 1) {
    const answer = await read(page)
    if (!answer.ok) {
      snapshot.incomplete.push(answer.message)
      if (!first) break
      continue
    }
    first ??= answer.value
    if (answer.value.total !== first.total) snapshot.incomplete.push(`${what}: the shop counted ${first.total} on page 1 and ${answer.value.total} on page ${page}.`)
    for (const row of rowsOf(answer.value)) rows.set(idOf(row), row)
    refused.push(...answer.value.refused)
  }
  const received = rows.size + refused.length
  if (first && received !== first.total) snapshot.incomplete.push(`${what}: ${received} entries received of the ${first.total} the shop has.`)
  return { rows: [...rows.values()], refused, first }
}

export async function readShop(port: ProductMasterReadPort, pause: Pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<ShopSnapshot> {
  const snapshot: ShopSnapshot = { groups: [], terms: [], refusedGroups: [], refusedTerms: [], attributes: [], shortcodes: [], products: new Map(), failures: [], incomplete: [] }

  let tooOld = false
  const terms = await pages('Product terms', (page) => patiently(pause, async () => {
    const answer = await port.terms(page)
    if (!answer.ok && answer.code === 'helper_too_old') tooOld = true
    return answer
  }), (page) => page.terms, (term) => term.externalId, snapshot)
  // Nothing else is asked of a plugin that cannot answer it.
  if (tooOld) return snapshot
  snapshot.terms = terms.rows
  snapshot.refusedTerms = terms.refused
  snapshot.attributes = terms.first?.attributes ?? []
  snapshot.shortcodes = terms.first?.shortcodes ?? []

  const groups = await pages('Translation groups', (page) => patiently(pause, () => port.translationGroups(page)), (page) => page.groups, (group) => (group.source ?? group.copies[0]!).externalId, snapshot)
  snapshot.groups = groups.rows
  snapshot.refusedGroups = groups.refused
  // "The shop has no such product" may only be read from a list that is whole and was understood.
  if (groups.refused.length > 0) snapshot.incomplete.push(`Translation groups: ${groups.refused.length} could not be read.`)
  if (groups.first && groups.rows.length === 0) snapshot.incomplete.push('Translation groups: the shop lists no products at all.')

  let unreachable = 0
  let stopped = false
  const product = async (externalId: string): Promise<WooProductRead | null> => {
    if (stopped) return null
    const held = snapshot.products.get(externalId)
    if (held) return held
    const answer = await patiently(pause, () => port.product(externalId))
    if (answer.ok) {
      unreachable = 0
      snapshot.products.set(externalId, answer.value)
      return answer.value
    }
    snapshot.failures.push({ externalId, gone: answer.code === 'not_found', why: answer.message })
    if (answer.code === 'not_found') return null
    unreachable = answer.code === 'unreachable' ? unreachable + 1 : 0
    if (HOPELESS.has(answer.code) || unreachable >= UNREACHABLE_IN_A_ROW) {
      stopped = true
      snapshot.incomplete.push(`Reading the products stopped: ${answer.message}`)
    }
    return null
  }
  for (const group of snapshot.groups) {
    for (const member of [...(group.source ? [group.source] : []), ...group.copies]) {
      const read = await product(member.externalId)
      for (const variation of read?.variationExternalIds ?? []) await product(variation)
    }
  }
  // One the shop lists and then says it does not have counts too: its old options must not be read instead.
  const unread = snapshot.failures.length
  if (unread > 0) snapshot.incomplete.push(`${unread} product${unread === 1 ? '' : 's'} could not be read, or the shop says it does not have ${unread === 1 ? 'it' : 'them'}.`)
  return snapshot
}
