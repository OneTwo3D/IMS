/**
 * Mintsoft timestamps with no offset ("2026-06-19T12:41:13.2852041") are the tenant's wall clock, which runs Europe/London
 * (BST in summer, GMT in winter), not the IMS server's zone. A value with an explicit offset or `Z` is read as given. A London
 * time that does not exist (spring-forward gap) or occurs twice (autumn fall-back hour) is unknown and reads as null.
 */
const ZONELESS = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/

const LONDON_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

function londonWallMs(instantMs: number): number {
  const p: Record<string, number> = {}
  for (const part of LONDON_PARTS.formatToParts(new Date(instantMs))) if (part.type !== 'literal') p[part.type] = Number(part.value)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
}

export function parseMintsoftTimestamp(value: string): Date | null {
  const trimmed = value.trim()
  const m = ZONELESS.exec(trimmed)
  if (!m) {
    const date = new Date(trimmed)
    return Number.isFinite(date.getTime()) ? date : null
  }
  const [, y, mo, d, h, mi, sec, frac] = m
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec ?? 0), Number((frac ?? '').slice(0, 3).padEnd(3, '0')))
  const check = new Date(wall)
  if (check.getUTCFullYear() !== Number(y) || check.getUTCMonth() + 1 !== Number(mo) || check.getUTCDate() !== Number(d) || check.getUTCHours() !== Number(h) || check.getUTCMinutes() !== Number(mi)) return null
  const wholeSecond = Math.floor(wall / 1000) * 1000
  // UK offsets are only ever 0 or +1 h: exactly one candidate must read back as the same London wall clock.
  const matches = [0, 60 * 60_000].map((offset) => wall - offset).filter((instant) => londonWallMs(instant) === wholeSecond)
  return matches.length === 1 ? new Date(matches[0]) : null
}
