import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'

/**
 * THE DAY'S SPENDING ON MACHINE TRANSLATION, one `product_translation_spend` row per UTC day, in whole millionths of a US dollar.
 *
 * The highest cost a call can have is RESERVED before it is sent, in one conditional statement, so that runs side by side cannot pass the budget together. The call is then SETTLED with
 * the real counts. A call whose outcome is not known (a time-out) keeps its reservation; one the service refused without using anything gives it back. As the daily call budgets of the
 * shipping and duty providers (lib/connectors/daily-call-counter.ts): counted before it is sent, and an unreadable budget is zero. Those count calls in settings rows under a lock;
 * money that is settled afterwards needs a row of numbers.
 */
export type Prices = { inputUsdPerMtok: string; outputUsdPerMtok: string }
export type Reservation = { day: string; micros: bigint }

/** A price per million tokens in dollars is, per token, that many millionths of a dollar. Rounded up. */
export function costMicros(inputTokens: number, outputTokens: number, prices: Prices): bigint {
  return BigInt(toDecimal(prices.inputUsdPerMtok).mul(inputTokens).add(toDecimal(prices.outputUsdPerMtok).mul(outputTokens)).ceil().toFixed(0))
}

/** `too_large`: more than the whole day's budget, so it can never be sent. `spent`: today's budget does not hold it. */
export async function reserveSpend(args: { now: Date; inputTokens: number; outputTokens: number; prices: Prices; budgetUsd: string }): Promise<{ ok: true; reservation: Reservation } | { ok: false; why: 'spent' | 'too_large' }> {
  const budget = BigInt(toDecimal(args.budgetUsd).mul(1_000_000).floor().toFixed(0))
  const micros = costMicros(args.inputTokens, args.outputTokens, args.prices)
  if (budget <= BigInt(0)) return { ok: false, why: 'spent' }
  if (micros > budget) return { ok: false, why: 'too_large' }
  const day = args.now.toISOString().slice(0, 10)
  const taken = await db.$executeRaw`
    INSERT INTO "product_translation_spend" AS spend ("day", "calls", "costMicros") VALUES (${day}, 1, ${micros})
    ON CONFLICT ("day") DO UPDATE SET "calls" = spend."calls" + 1, "costMicros" = spend."costMicros" + ${micros}, "updatedAt" = CURRENT_TIMESTAMP
    WHERE spend."costMicros" + ${micros} <= ${budget}`
  return taken === 1 ? { ok: true, reservation: { day, micros } } : { ok: false, why: 'spent' }
}

/** The reservation exchanged for what the call really used. */
export async function settleSpend(reservation: Reservation, used: { inputTokens: number; outputTokens: number }, prices: Prices): Promise<void> {
  const whole = (value: number) => (Number.isSafeInteger(value) && value > 0 ? value : 0)
  const inputTokens = whole(used.inputTokens)
  const outputTokens = whole(used.outputTokens)
  await db.productTranslationSpend.update({
    where: { day: reservation.day },
    data: { inputTokens: { increment: inputTokens }, outputTokens: { increment: outputTokens }, costMicros: { increment: costMicros(inputTokens, outputTokens, prices) - reservation.micros } },
  })
}

/** For a call the service refused without using anything. The call stays counted. */
export async function releaseSpend(reservation: Reservation): Promise<void> {
  await db.productTranslationSpend.update({ where: { day: reservation.day }, data: { costMicros: { decrement: reservation.micros } } })
}
