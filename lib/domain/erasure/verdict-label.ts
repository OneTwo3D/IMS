/** Operator-facing wording of one system's erasure verdict on the Erasure records page. The same verdict word is stored for every system, so the label names the system it belongs to. */
export const ERASURE_SYSTEM_LABEL: Record<string, string> = { storefront: 'Storefront', accounting: 'Accounting (Xero)', warehouse: 'Warehouse', carrierPortal: 'Carrier portal' }

const GENERIC_VERDICT_LABEL: Record<string, string> = {
  'erased-at-source': 'Erased at source',
  'retained-legal-obligation': 'Kept by law (accounting records, six years)',
  refused: 'Not written; handle by hand',
  'not-technically-possible': 'Cannot be erased there',
  'not-applicable': 'Nothing held',
  'not-attempted': 'Not attempted',
}

const PLACE: Record<string, string> = { storefront: 'the storefront', accounting: 'Xero', warehouse: 'the warehouse', carrierPortal: 'the carrier portal' }

export function erasureVerdictLabel(system: string, verdict: string): string {
  const generic = GENERIC_VERDICT_LABEL[verdict]
  if (generic) return generic
  const at = PLACE[system] ?? `${system}`
  const what = system === 'storefront' ? 'order addresses or storefront accounts' : 'data'
  if (verdict === 'propagated') return `Erased at ${at} (request completed)`
  if (verdict === 'addresses-skipped') return `Partly erased at ${at}: some ${what} were not sent`
  if (verdict === 'addresses-skipped-items-kept') return `Partly erased at ${at}: some ${what} were not sent, and ${system === 'storefront' ? 'the shop' : 'the system'} kept some data`
  if (verdict === 'propagated-items-kept') return `Erased at ${at}, but ${system === 'storefront' ? 'the shop' : 'the system'} kept some data`
  return verdict
}
