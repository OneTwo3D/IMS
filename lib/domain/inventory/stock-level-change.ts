import { z } from 'zod'
import { toDecimal } from '@/lib/domain/math/decimal'

/** A stock figure a level change names: from 0 to the largest quantity the scanner may move, with at most 4 decimals. */
export const stockLevelQtySchema = z.number().min(0).max(10_000_000)
  .refine((qty) => toDecimal(qty).decimalPlaces() <= 4, 'At most 4 decimals.')

export const SCANNER_STOCK_WAREHOUSE_REFUSAL =
  'The stock of this warehouse cannot be changed with a scanner: it is not active, or an external warehouse system runs it.'
export const SCRAP_WAREHOUSE_REFUSAL =
  'This stock cannot be scrapped here: the warehouse is not active, or an external warehouse system runs it. Use a stock adjustment instead.'
