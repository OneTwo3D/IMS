import { LiveSettingMissing } from '../quote/live-deps'
import { shopQuoteDeps } from '../quote/shop-deps'
import { refusal } from './shop-route'

/** The sources of one quote for a route. A fee setting that is not stored is named to the shop; a price is never given without it. */
export async function shopQuoteSources() {
  try {
    return await shopQuoteDeps()
  } catch (error) {
    if (error instanceof LiveSettingMissing) throw refusal('not_configured', 'Baskets cannot be priced: a setting is not stored.', { setting: error.setting })
    throw error
  }
}
