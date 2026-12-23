/** The scanner PIN rules. Pure, so the Devices page and the action share them. */
export const MOBILE_PIN_MIN_LENGTH = 6
export const MOBILE_PIN_MAX_LENGTH = 12
/** Wrong scanner PINs against one user since their last PIN sign-in or PIN set, after which the PIN is locked. */
export const MOBILE_PIN_LOCK_AFTER = 20

export const isMobilePinLocked = (failures: number) => failures >= MOBILE_PIN_LOCK_AFTER

/** The longest each month can be: February counts 29, because two-digit years do not say which year it is. */
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const isDayOfYear = (month: string, day: string) => Number(day) >= 1 && Number(day) <= (DAYS_IN_MONTH[Number(month) - 1] ?? 0)
const isPlausibleYear = (year: string) => /^(19|20)/.test(year)

/** A birthday or other date: DDMMYY, MMDDYY or YYMMDD, or DDMMYYYY, MMDDYYYY or YYYYMMDD with a year from 1900 to 2099. */
function looksLikeDate(pin: string): boolean {
  if (pin.length === 6) {
    const [a, b, c] = [pin.slice(0, 2), pin.slice(2, 4), pin.slice(4)]
    return isDayOfYear(b, a) || isDayOfYear(a, b) || isDayOfYear(b, c)
  }
  if (pin.length === 8) {
    const [a, b, year] = [pin.slice(0, 2), pin.slice(2, 4), pin.slice(4)]
    if (isPlausibleYear(year) && (isDayOfYear(b, a) || isDayOfYear(a, b))) return true
    return isPlausibleYear(pin.slice(0, 4)) && isDayOfYear(pin.slice(4, 6), pin.slice(6))
  }
  return false
}

/** Returns a message naming what is wrong with the PIN, or null when it is acceptable. */
export function validateMobilePin(pin: unknown): string | null {
  if (typeof pin !== 'string' || !/^\d+$/.test(pin)) return 'The PIN must be digits only.'
  if (pin.length < MOBILE_PIN_MIN_LENGTH) return `The PIN must be at least ${MOBILE_PIN_MIN_LENGTH} digits.`
  if (pin.length > MOBILE_PIN_MAX_LENGTH) return `The PIN must be at most ${MOBILE_PIN_MAX_LENGTH} digits.`
  if (/^(\d)\1+$/.test(pin)) return 'The PIN must not be one digit repeated.'
  const digits = [...pin].map(Number)
  const steps = digits.slice(1).map((digit, index) => digit - digits[index])
  if (steps.every((step) => step === 1) || steps.every((step) => step === -1)) {
    return 'The PIN must not be a straight run of digits such as 123456.'
  }
  if (looksLikeDate(pin)) return 'The PIN must not be a date, such as a birthday.'
  return null
}
