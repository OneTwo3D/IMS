export type DateWindow = readonly [from: Date, to: Date]

/**
 * The date windows the dashboard reads sales orders for: every window it shows, none starting before `floor`, with overlapping and
 * touching ones joined.
 */
export function mergeDateWindows(windows: readonly DateWindow[], floor: Date): { from: Date; to: Date }[] {
  const clipped = windows
    .map(([from, to]) => ({ from: from < floor ? floor : from, to }))
    .filter((window) => window.from <= window.to)
    .sort((a, b) => a.from.getTime() - b.from.getTime())

  const merged: { from: Date; to: Date }[] = []
  for (const window of clipped) {
    const last = merged.at(-1)
    if (!last || window.from.getTime() > last.to.getTime() + 1) merged.push({ ...window })
    else if (window.to > last.to) last.to = window.to
  }
  return merged
}
