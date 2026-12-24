import type { BusinessIdFact, ProviderResult } from '../quote/types'
import type { BalanceFact, BalanceProvider, BusinessIdValidator, DutyProvider, DutyQuote, DutyRequest, ShippingOption, ShippingProvider, ShippingRequest } from './types'

/** Deterministic providers for tests and replays. Each returns the value it was given and keeps every call in `calls`. */

type FailureReason = Extract<ProviderResult<never>, { ok: false }>['reason']

function recording<Request, Answer>(answer: Answer) {
  const calls: Request[] = []
  return { calls, call: async (request: Request): Promise<Answer> => { calls.push(request); return answer } }
}

const failure = (reason: FailureReason) => ({ ok: false as const, reason, code: `test_${reason}` })

export function fixedShipping(options: ShippingOption[]): ShippingProvider & { calls: ShippingRequest[] } {
  const { calls, call } = recording<ShippingRequest, ProviderResult<ShippingOption[]>>({ ok: true, value: options })
  return { calls, options: call }
}

export function failingShipping(reason: FailureReason): ShippingProvider & { calls: ShippingRequest[] } {
  const { calls, call } = recording<ShippingRequest, ProviderResult<ShippingOption[]>>(failure(reason))
  return { calls, options: call }
}

export function fixedDuty(quote: DutyQuote): DutyProvider & { calls: DutyRequest[] } {
  const { calls, call } = recording<DutyRequest, ProviderResult<DutyQuote>>({ ok: true, value: quote })
  return { calls, quote: call }
}

export function failingDuty(reason: FailureReason): DutyProvider & { calls: DutyRequest[] } {
  const { calls, call } = recording<DutyRequest, ProviderResult<DutyQuote>>(failure(reason))
  return { calls, quote: call }
}

export function fixedBalances(amounts: BalanceFact[]): BalanceProvider & { calls: { codes: string[]; currency: string }[] } {
  const { calls, call } = recording<{ codes: string[]; currency: string }, ProviderResult<BalanceFact[]>>({ ok: true, value: amounts })
  return { calls, balances: (codes, currency) => call({ codes, currency }) }
}

export function fixedBusinessId(state: BusinessIdFact['state']): BusinessIdValidator & { calls: Parameters<BusinessIdValidator['check']>[0][] } {
  const { calls, call } = recording<Parameters<BusinessIdValidator['check']>[0], BusinessIdFact>({ state })
  return { calls, check: call }
}
