import type { XeroSettings } from '@/lib/connectors/xero/settings'

/** Every account role mapped, so only the warranty check can add to the missing list. */
export function getDefaultXeroSettingsForTest(): XeroSettings {
  return new Proxy({} as XeroSettings, { get: () => 'X' })
}
