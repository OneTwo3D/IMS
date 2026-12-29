/**
 * THE ONE PERIOD DATE OF A SALES ORDER AND OF A REFUND, for every sales, margin, customer, product and profitability report and the front page.
 *
 * An order belongs to the day the SHOP took it (`externalCreatedAt`); `createdAt` is when IMS received it, which for an imported order can be years
 * later, so it is used only when the shop gave no date (an order made in IMS). A refund belongs to the day the shop made it (`shopRefundedAt`), else
 * `refundedAt`. REPORTING ONLY: accounting days, posting dates and the daily batch do not read these.
 *
 * Both filters stay in the database. They return a fragment owning only `AND`, so it can be spread beside `status` / `OR` conditions; put any other
 * `AND` entries through it, not over it.
 */
import type { Prisma } from '@/app/generated/prisma/client'

export type DateRange = { gte?: Date; gt?: Date; lt?: Date; lte?: Date }

export function orderDate(order: { externalCreatedAt?: Date | null; createdAt: Date }): Date {
  return order.externalCreatedAt ?? order.createdAt
}

export function orderDateClause(range: DateRange): Prisma.SalesOrderWhereInput {
  return { OR: [{ externalCreatedAt: range }, { externalCreatedAt: null, createdAt: range }] }
}

export function refundDate(refund: { shopRefundedAt?: Date | null; refundedAt: Date }): Date {
  return refund.shopRefundedAt ?? refund.refundedAt
}

export function refundDateClause(range: DateRange): Prisma.SalesOrderRefundWhereInput {
  return { OR: [{ shopRefundedAt: range }, { shopRefundedAt: null, refundedAt: range }] }
}

/** The lines of the live refunds the shop made in the period. */
export function refundLinesInPeriodWhere(range: DateRange): Prisma.SalesOrderRefundLineWhereInput {
  return { refund: { deletedAt: null, AND: [refundDateClause(range)] } }
}
