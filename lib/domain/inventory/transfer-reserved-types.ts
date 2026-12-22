// Plain types shared by the server side and the transfer screens (no server imports).

/** One order line's worth of reservation a transfer would release. */
export type ReservedRelease = { orderId: string; orderRef: string; productId: string; sku: string; qty: number }

export type ReservedShortfall = { productId: string; sku: string; requested: number; onHand: number; reserved: number; unitsShort: number }

/** The "needs confirmation" answer: what is short and which orders would lose reserved units. */
export type ReservedStockWarning = { shortfalls: ReservedShortfall[]; releases: ReservedRelease[] }

/** What the operator confirmed: the releases exactly as they were shown. */
export type ConfirmedRelease = { orderId: string; productId: string; qty: number }

/** `acceptAny` is for a physical fact already recorded elsewhere (the Qoblex delta sync): only the system actor can ask for it. */
export type ReservedStockPolicy = { confirmed: ConfirmedRelease[] } | { acceptAny: true }
