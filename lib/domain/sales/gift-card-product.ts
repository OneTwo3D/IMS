/**
 * WHETHER A PRODUCT IS A GIFT CARD (`Product.giftCard`), and the mark its order lines take from that (`SalesOrderLine.giftCard`), so that
 * their sale is posted to the gift card liability and not to Sales (lib/domain/accounting/gift-card-sold-account.ts).
 *
 * `Product.giftCard`: true a gift card, false staff said it is not one, null nobody said. The mark is each product's OWN: nothing is worked out
 * from the parent, so moving a product under another parent never changes it. A variation gets its own copy when it is created
 * (`giftCardMarkForNewVariation`) and when someone who may set the mark changes the parent's answer.
 * Every writer of a new order line passes it through `withProductGiftCardMark`, with one exception ON PURPOSE: a webshop order. Its checkout
 * decided which lines are cards when it started, so it says `giftCardDecided` to the create (lib/domain/sales/order-creation.ts), which then
 * does not ask the product again: a paid order is written as it was sold. Do not put the call back there.
 * A line that already says yes or no is left as it is, and changing the product never touches lines already written.
 */
import type { Prisma } from '@/app/generated/prisma/client'

type GiftCardProductClient = Pick<Prisma.TransactionClient, 'product'>

/**
 * THE ONE RULE FOR EVERY WRITER THAT CREATES A VARIATION: it takes its own copy of a gift card parent's mark, where the writer may set the mark
 * (`mayMark`: a user with the price permission, or the shop import and other system writers). Where the writer may not, nothing is set and
 * `unmarked` says so, for the caller to report.
 */
export async function giftCardMarkForNewVariation(
  client: GiftCardProductClient,
  parentId: string | null | undefined,
  mayMark: boolean,
): Promise<{ data: { giftCard?: true }; unmarked: boolean }> {
  if (!parentId) return { data: {}, unmarked: false }
  const parent = await client.product.findFirst({ where: { id: parentId, giftCard: true }, select: { giftCard: true } })
  if (parent?.giftCard !== true) return { data: {}, unmarked: false }
  return mayMark ? { data: { giftCard: true }, unmarked: false } : { data: {}, unmarked: true }
}

/** What a writer reports for a variation of a gift card it had to leave unmarked. */
export const UNMARKED_GIFT_CARD_VARIATION = 'its parent is a gift card, but only a user with the price permission can set the Gift card mark, so it was created unmarked and its sales would post to Sales. Ask such a user to set Gift card to Yes on it.'

/** The lines as given, with `giftCard: true` where the line does not yet say and its product is a gift card. */
export async function withProductGiftCardMark<L extends { productId?: string | null; giftCard?: boolean | null }>(
  client: GiftCardProductClient,
  lines: readonly L[],
): Promise<Array<L & { giftCard?: boolean | null }>> {
  const ids = [...new Set(lines.flatMap((line) => (line.giftCard == null && line.productId ? [line.productId] : [])))]
  if (ids.length === 0) return [...lines]
  const products = await client.product.findMany({ where: { id: { in: ids }, giftCard: true }, select: { id: true, giftCard: true } })
  const cards = new Set(products.filter((product) => product.giftCard === true).map((product) => product.id))
  return lines.map((line) => (line.giftCard == null && line.productId && cards.has(line.productId) ? { ...line, giftCard: true } : line))
}

/** The shop (or an operator's answer) said a line of these products sold a gift card: remember it on the product, unless staff have already said. */
export async function rememberGiftCardProducts(client: GiftCardProductClient, productIds: ReadonlyArray<string | null | undefined>): Promise<void> {
  const ids = [...new Set(productIds.filter((id): id is string => Boolean(id)))]
  if (ids.length === 0) return
  await client.product.updateMany({ where: { id: { in: ids }, giftCard: null }, data: { giftCard: true } })
}
