import { db } from '@/lib/db'
import { readServiceAccount } from '@/lib/mobile/push/service-account'

export const PUSH_ENABLED_KEY = 'mobile_push_enabled'
export const PUSH_TITLE_PREFIX_KEY = 'mobile_push_title_prefix'
/** Set once the current matches have been recorded without sending them. Removed whenever push is off. */
export const PUSH_BASELINE_KEY = 'mobile_push_baseline_at'
/** Set while the sending key is refused, so that it is warned about once and not once per message. */
export const PUSH_CONFIG_WARNED_KEY = 'mobile_push_config_warned_at'
export const PUSH_TITLE_PREFIX_MAX_LENGTH = 20

type SettingClient = Pick<typeof db, 'setting'>

/** The scanner API is on AND push is switched on. A missing row is off. */
export async function isPushSwitchedOn(client: SettingClient = db): Promise<boolean> {
  const rows = await client.setting.findMany({ where: { key: { in: ['mobile_api_enabled', PUSH_ENABLED_KEY] } } })
  return rows.length === 2 && rows.every((row) => row.value === 'true')
}

/** What `push` in /meta says: switched on and the sending key parses. */
export async function isPushAvailable(): Promise<boolean> {
  return (await isPushSwitchedOn()) && readServiceAccount().state === 'ok'
}

export async function pushTitlePrefix(client: SettingClient = db): Promise<string> {
  const row = await client.setting.findUnique({ where: { key: PUSH_TITLE_PREFIX_KEY } })
  return row?.value.trim() ?? ''
}
