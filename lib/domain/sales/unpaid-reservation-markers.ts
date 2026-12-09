import { Prisma } from '@/app/generated/prisma/client'

/**
 * The two durable markers of the unpaid-order reservation release, on `sales_orders`. They are written with RAW SQL on purpose: a Prisma write stamps `updatedAt`, and the warehouse push sweep reads
 * "order.updatedAt newer than the push" as "the order changed since it was pushed", so a marker write on a pushed order would queue an amendment to the warehouse that carries no order change.
 * Every statement is also scoped to rows it actually changes, so the common case (no marker) writes nothing.
 */
type RawClient = { $executeRaw(query: Prisma.Sql): Promise<number> }

/** Stamped in the release transaction (the order is a release candidate, so it has no warehouse push). */
export async function stampUnpaidReservationReleased(tx: RawClient, orderId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`UPDATE "sales_orders" SET "unpaid_reservation_released_at" = NOW() WHERE "id" = ${orderId}`)
}

/** Cleared when an allocation reserves the order again. Touches nothing unless the marker is set. */
export async function clearUnpaidReservationReleased(tx: RawClient, orderId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`UPDATE "sales_orders" SET "unpaid_reservation_released_at" = NULL WHERE "id" = ${orderId} AND "unpaid_reservation_released_at" IS NOT NULL`)
}

/** A person giving the reservation back revokes the keep decision. Touches nothing unless the marker is set. */
export async function clearReservationKeptByOperator(tx: RawClient, orderId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`UPDATE "sales_orders" SET "reservation_kept_by_operator_at" = NULL WHERE "id" = ${orderId} AND "reservation_kept_by_operator_at" IS NOT NULL`)
}

/** A person allocated or processed the order. Set only for an order the release could ever take: unpaid, Pending payment / Allocated, linked to the storefront, never pushed to the warehouse. */
export async function markReservationKeptByOperator(tx: RawClient, orderId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    UPDATE "sales_orders" SET "reservation_kept_by_operator_at" = NOW()
    WHERE "id" = ${orderId} AND "paidAt" IS NULL AND "status" IN ('PENDING_PAYMENT', 'ALLOCATED')
      AND EXISTS (SELECT 1 FROM "shopping_order_links" l WHERE l."orderId" = "sales_orders"."id" AND l."connector" = 'woocommerce')
      AND NOT EXISTS (SELECT 1 FROM "wms_order_push_links" w WHERE w."orderId" = "sales_orders"."id")`)
}
