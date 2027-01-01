/**
 * What the Ship Parcel dialog and the shipment cards show. Import-free: the sales order page (a client component) uses it.
 */

/** Lower case, punctuation to spaces; "+" is kept so that "Collect+" is not the word "collect". */
function words(text: string): string {
  return ` ${text.toLowerCase().replace(/[^a-z0-9+]+/g, ' ').trim()} `
}

/**
 * The configured carrier to preselect for an order's shipping service, or null when none or more than one fits.
 * A service that IS a carrier's name wins; otherwise the carrier's name (either side of a "/") must appear in the service as whole words.
 */
export function matchCarrier(shippingService: string | null | undefined, carriers: readonly string[]): string | null {
  const service = words(shippingService ?? '')
  if (!service.trim()) return null
  const exact = carriers.filter((c) => words(c) === service)
  if (exact.length === 1) return exact[0]!
  const found = carriers.filter((c) => c.split('/').some((name) => words(name).trim() !== '' && service.includes(words(name))))
  return found.length === 1 ? found[0]! : null
}

/** "Parcel 1 of 2", from the parcel's position among the order's shipments. */
export function parcelLabel(index: number, count: number): string {
  return `Parcel ${index + 1} of ${count}`
}

export type TrackingEntry = { trackingNumber: string; carrier: string | null; parcel: string | null }

/** The numbers in a tracking field, which may hold several, comma separated: each has a tracking page of its own. */
export function trackingNumbers(field: string | null | undefined): string[] {
  return [...new Set((field ?? '').split(',').map((part) => part.trim()).filter(Boolean))]
}

/**
 * Every tracking number of the order for the page header: each parcel's with its own carrier, then any number the order holds that no
 * parcel carries (the order stores them comma separated), under the order's shipping service.
 */
export function orderTrackingEntries(
  shipments: ReadonlyArray<{ trackingNumber: string | null; shippingService: string | null }>,
  orderTracking: string | null,
  orderService: string | null,
): TrackingEntry[] {
  const entries: TrackingEntry[] = []
  const seen = new Set<string>()
  const add = (trackingNumber: string, carrier: string | null, parcel: string | null) => {
    if (seen.has(trackingNumber)) return
    seen.add(trackingNumber)
    entries.push({ trackingNumber, carrier, parcel })
  }
  shipments.forEach((s, index) => {
    for (const number of trackingNumbers(s.trackingNumber)) add(number, s.shippingService, parcelLabel(index, shipments.length))
  })
  for (const number of trackingNumbers(orderTracking)) add(number, orderService, null)
  return entries
}
