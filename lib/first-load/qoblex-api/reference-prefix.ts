/**
 * What the first load from the Qoblex API puts in front of a Qoblex purchase-order or transfer number to make the IMS reference. The delta sync finds
 * first-loaded documents by it, so both read it from here.
 */
export const QOBLEX_REFERENCE_PREFIX = 'QBX-'
