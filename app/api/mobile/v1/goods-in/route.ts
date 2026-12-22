import { getGoodsInContents } from '@/app/actions/goods-in'
import { mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

export const GET = mobileRoute({}, async () => {
  const { warehouse, items } = await getGoodsInContents()
  return { warehouse, items }
})
