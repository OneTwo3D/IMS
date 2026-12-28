import type { Prisma } from '@/app/generated/prisma/client'
import { getSettingValue } from '@/lib/settings-store'
import { parseProductMasterMap, PRODUCT_MASTER_GROUPS, type ProductMasterGroup, type ProductMasterMap } from './groups'

/** The switch of the product editor. Off by default, on only for the exact string `true`; registered in lib/domain/settings/system-switches.ts. */
export const PRODUCT_EDITOR_SWITCH_KEY = 'product_editor_enabled'

/** Which system masters each group, as a JSON object. Not a switch and not a preference: no generic settings writer may write it. */
export const PRODUCT_MASTER_SETTING = 'product_master_groups'

export async function isProductEditorEnabled(): Promise<boolean> {
  return (await getSettingValue(PRODUCT_EDITOR_SWITCH_KEY)) === 'true'
}

export async function getProductMasterMap(): Promise<ProductMasterMap> {
  return parseProductMasterMap(await getSettingValue(PRODUCT_MASTER_SETTING))
}

/**
 * THE GROUPS THE IMS HAS EVER MASTERED, as a JSON list of group names. Written by whatever writes `product_master_groups` (the cut-over; not built yet) and by nothing else, and never shortened:
 * the import overwrites rows of a group that went back to WooCommerce only on an explicit confirmation.
 */
export const PRODUCT_MASTER_ONCE_IMS_SETTING = 'product_master_groups_once_ims'

/** No setting stored: no group has been. A value that cannot be read counts as every group, so that nothing is overwritten by mistake. */
export async function getOnceImsGroups(): Promise<ProductMasterGroup[]> {
  const value = await getSettingValue(PRODUCT_MASTER_ONCE_IMS_SETTING)
  if (value === null || value === undefined || value === '') return []
  let stored: unknown = null
  try {
    stored = JSON.parse(value)
  } catch {
    // Unreadable.
  }
  if (!Array.isArray(stored) || !stored.every((name) => (PRODUCT_MASTER_GROUPS as readonly unknown[]).includes(name))) return [...PRODUCT_MASTER_GROUPS]
  return PRODUCT_MASTER_GROUPS.filter((group) => stored.includes(group))
}

/** Hosts besides the shop's own that the product import may fetch pictures from; none unless named (lib/domain/settings/system-switches.ts). */
export const PRODUCT_IMPORT_PICTURE_HOSTS_SETTING = 'product_import_picture_hosts'

/** A host name with a domain: no address, port, path or `localhost`. The rule of the setting (lib/domain/settings/system-switches.ts holds the same one). */
export const PICTURE_HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** Judged again where it is read: the row can have been written past the settings command. What is no host name is left out and named in `invalid`. */
export async function getProductImportPictureHostSetting(): Promise<{ hosts: string[]; invalid: string[] }> {
  const named = ((await getSettingValue(PRODUCT_IMPORT_PICTURE_HOSTS_SETTING)) ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean)
  return { hosts: named.filter((host) => PICTURE_HOST_NAME.test(host)), invalid: named.filter((host) => !PICTURE_HOST_NAME.test(host)) }
}

export async function getProductImportPictureHosts(): Promise<string[]> {
  return (await getProductImportPictureHostSetting()).hosts
}

/**
 * The map as a save judges by it: read inside its transaction, the row held against a change until the save commits. A map that was never stored has no row to hold; it reads as WooCommerce
 * mastering everything.
 */
export async function mastersIn(tx: Prisma.TransactionClient): Promise<ProductMasterMap> {
  const rows = await tx.$queryRaw<{ value: string }[]>`SELECT "value" FROM "settings" WHERE "key" = ${PRODUCT_MASTER_SETTING} FOR SHARE`
  return parseProductMasterMap(rows[0]?.value)
}
