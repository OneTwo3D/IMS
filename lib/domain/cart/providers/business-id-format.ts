import { tidyNumber } from '@/lib/connectors/vat-validation/tidy-number'
import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'

/** THE FORM OF A BUSINESS IDENTIFIER, as the live check asks about it (providers/business-ids.ts). Pure. */

/** Greece is `GR` in an EORI, as it is as a country, and `EL` in a VAT number. A typed `EL` EORI is that `GR` number: asked, remembered and returned so. */
export function eoriToCheck(given: string | null): string | null {
  const eori = tidyNumber(given).replace(/^EL/, 'GR')
  return /^[A-Z]{2}[A-Z0-9]{1,15}$/.test(eori) && EU27.has(eori.slice(0, 2)) ? eori : null
}

/** VIES's own general pattern after the country; no rules of one country. */
export function vatToCheck(given: string | null): { countryCode: string; vatNumber: string } | null {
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
