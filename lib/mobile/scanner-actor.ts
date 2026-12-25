/**
 * Who an activity-log entry shows as its user. An entry written during a scanner request carries `metadata.scanner`
 * (lib/mobile/principal.ts); it then names the scanner, and says when nobody had signed in on it (the user is then the
 * person who paired it). Imported by client components: keep it free of imports.
 */
export function actorLabel(userName: string | null, metadata: unknown): string {
  const who = userName ?? 'System'
  const scanner = (metadata as { scanner?: { deviceName?: unknown; operator?: unknown } } | null)?.scanner
  if (!scanner || typeof scanner.deviceName !== 'string') return who
  return `${who} (scanner ${scanner.deviceName}${scanner.operator === true ? '' : ', nobody signed in'})`
}
