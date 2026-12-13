/**
 * The "HS codes to review (N)" button on the Products page header. `pendingCount` is null when
 * the viewer lacks inventory.edit (the page does not fetch it), which hides the button; zero
 * still shows it so the review queue stays reachable.
 */
export function hsReviewButton(pendingCount: number | null): { href: string; label: string } | null {
  if (pendingCount === null) return null
  return { href: '/trade/hs-code-review', label: `HS codes to review (${pendingCount})` }
}
