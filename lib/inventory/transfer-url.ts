/**
 * The link to one warehouse transfer. The query parameter makes the transfers page load that transfer even when it is older than
 * the ones it lists (the server never sees the fragment); the fragment scrolls to its row.
 */
export function transferHref(transferId: string): string {
  return `/stock-control/transfers?transfer=${encodeURIComponent(transferId)}#transfer-${transferId}`
}
