/** The `?search=` value for the customers and suppliers lists (the top-bar search links here): first value, trimmed, capped. */
export function normaliseContactsSearchParam(raw: string | string[] | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : raw
  return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
}
