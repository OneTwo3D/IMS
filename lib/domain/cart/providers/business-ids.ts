import { createHash } from 'node:crypto'

import { tidyNumber, type AskDeps, type NumberCheck } from '@/lib/connectors/vat-validation/ask'
import { checkEosEori } from '@/lib/connectors/vat-validation/eos-client'
import { checkViesVatNumber } from '@/lib/connectors/vat-validation/vies-client'
import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'

import type { BusinessIdFact } from '../quote/types'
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

/** Greece is `GR` in an EORI, as it is as a country, and `EL` in a VAT number. A typed `EL` EORI is that `GR` number: asked, remembered and returned so. */
function eoriToCheck(given: string | null): string | null {
  const eori = tidyNumber(given).replace(/^EL/, 'GR')
  return /^[A-Z]{2}[A-Z0-9]{1,15}$/.test(eori) && EU27.has(eori.slice(0, 2)) ? eori : null
}

/** VIES's own general pattern after the country; no rules of one country. */
function vatToCheck(given: string | null): { countryCode: string; vatNumber: string } | null {
  const number = tidyNumber(given)
  const countryCode = number.startsWith('GR') ? 'EL' : number.slice(0, 2)
  const vatNumber = number.slice(2)
  return (countryCode === 'EL' || EU27.has(countryCode)) && /^[0-9A-Z+*]{2,12}$/.test(vatNumber) ? { countryCode, vatNumber } : null
}

/** A typed identifier in the form the check asks about and accepts, or null where it is of no format that is ever asked. */
export function identifierAsChecked(kind: 'eori' | 'vat_number', typed: string | null): string | null {
  if (kind === 'eori') return eoriToCheck(typed)
  const vat = vatToCheck(typed)
  return vat === null ? null : vat.countryCode + vat.vatNumber
}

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
