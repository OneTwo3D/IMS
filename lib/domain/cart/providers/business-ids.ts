import { createHash } from 'node:crypto'

import type { AskDeps, NumberCheck } from '@/lib/connectors/vat-validation/ask'
import { checkEosEori } from '@/lib/connectors/vat-validation/eos-client'
import { checkViesVatNumber } from '@/lib/connectors/vat-validation/vies-client'

import type { BusinessIdFact } from '../quote/types'
import { eoriToCheck, vatToCheck } from './business-id-format'
import { PAUSED_CODE } from './provider-guard'
import { shopState } from './shop-state'
import type { BusinessIdValidator } from './types'

/**
 * THE LIVE CHECK OF A BUSINESS IDENTIFIER (docs/cart-engine.md, "Business identifiers"). The EORI is asked of EOS first; only where it does not
 * count is the VAT number asked of VIES, so that a number leaves only when it is needed. An EORI of valid format whose service cannot be reached is
 * accepted unchecked (the owner's decision of 2026-12-08); a VAT number whose service cannot be reached is not. A number of a bad format is asked
 * of nobody. No GB number is checked: only destinations in the EU-27 are asked about, where one never counts.
 *
 * Answers are remembered in this process under a hash of the number (providers/shop-state.ts). Only the service and an outcome code are logged.
 */

export type BusinessIdSeams = Pick<AskDeps, 'fetchImpl' | 'timeoutMs'> & { now?: () => number }

export function liveBusinessIdValidator({ fetchImpl, timeoutMs, now = Date.now }: BusinessIdSeams = {}): BusinessIdValidator {
  /** One answer for a number: the remembered one, or one call that all who ask at once share, behind the guard of its service. */
  const ask = (service: 'eos' | 'vies', number: string, call: () => Promise<NumberCheck>): Promise<NumberCheck> => {
    const state = shopState()
    const key = `${service}:${createHash('sha256').update(number).digest('hex')}`
    return state.businessIds.get(key, async () => {
      const result = await state[service].ask<NumberCheck>(key, now, async (send) => {
        const answered = await send(async () => {
          const check = await call()
          return check.state === 'unavailable' ? { ok: false as const, reason: 'error' as const, code: check.code } : { ok: true as const, value: check }
        })
        return answered.ok ? answered : { ok: false, reason: 'error', code: answered.code }
      })
      if (result.ok) return result.value
      // While the service is left alone nothing was asked; the guard logs the pause once.
      if (result.code !== PAUSED_CODE) console.warn(`[cart] ${service} unavailable: ${result.code}`)
      return { state: 'unavailable', code: result.code }
    }, now)
  }

  return {
    async check({ vatNumber, eori }): Promise<BusinessIdFact> {
      const byEori = eoriToCheck(eori)
      const eoriCheck = byEori === null ? null : await ask('eos', byEori, () => checkEosEori(byEori, { fetchImpl, timeoutMs }))
      if (byEori !== null && eoriCheck?.state === 'valid') return { state: 'valid', identifier: { kind: 'eori', value: byEori } }

      const vat = vatToCheck(vatNumber)
      const full = vat === null ? '' : vat.countryCode + vat.vatNumber
      const vatCheck = vat === null ? null : await ask('vies', full, () => checkViesVatNumber(vat, { fetchImpl, timeoutMs }))
      if (vatCheck?.state === 'valid') return { state: 'valid', identifier: { kind: 'vat_number', value: full } }

      if (byEori !== null && eoriCheck?.state === 'unavailable') return { state: 'unverified', identifier: { kind: 'eori', value: byEori } }
      return { state: vatCheck?.state === 'unavailable' ? 'unavailable' : 'invalid' }
    },
  }
}
