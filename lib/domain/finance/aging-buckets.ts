/** The day limits of the AR and AP aging buckets, and the headings that go with them. Imports nothing. */

export type AgingBucketFilters = { bucket1Days?: number; bucket2Days?: number; bucket3Days?: number }

export function bucketConfig(filters: AgingBucketFilters): { buckets: [number, number, number]; notices: string[] } {
  const notices: string[] = []
  const b1 = Number.isInteger(filters.bucket1Days) && (filters.bucket1Days ?? 0) > 0 ? filters.bucket1Days as number : 30
  if (filters.bucket1Days != null && b1 !== filters.bucket1Days) notices.push('Invalid bucket1Days was ignored; bucket 1 must be a positive integer.')
  const b2 = Number.isInteger(filters.bucket2Days) && (filters.bucket2Days ?? 0) > b1 ? filters.bucket2Days as number : 60
  if (filters.bucket2Days != null && b2 !== filters.bucket2Days) notices.push('Invalid bucket2Days was ignored; bucket 2 must be greater than bucket 1.')
  const b3 = Number.isInteger(filters.bucket3Days) && (filters.bucket3Days ?? 0) > b2 ? filters.bucket3Days as number : 90
  if (filters.bucket3Days != null && b3 !== filters.bucket3Days) notices.push('Invalid bucket3Days was ignored; bucket 3 must be greater than bucket 2.')
  return { buckets: [b1, b2, b3], notices }
}

export type AgingBucketLabels = Record<'bucket1' | 'bucket2' | 'bucket3' | 'bucket4', string>

/**
 * The column headings of the aging reports, on the screen and in the CSV, from the buckets the report actually uses.
 * An overdue document goes in the first bucket whose limit covers its age, so a limit at or below an
 * earlier one leaves that bucket empty (possible when an invalid value falls back to its default).
 */
export function agingBucketLabels(filters: AgingBucketFilters): AgingBucketLabels {
  let covered = 0
  const [bucket1, bucket2, bucket3] = bucketConfig(filters).buckets.map((limit, index) => {
    if (limit <= covered) return `Bucket ${index + 1} (empty)`
    const from = covered + 1
    covered = limit
    return from === limit ? `Day ${from}` : `${from}-${limit} days`
  })
  return { bucket1: bucket1!, bucket2: bucket2!, bucket3: bucket3!, bucket4: `Over ${covered} days` }
}
