/** The scanner PIN rules. Pure, so the Devices page and the action share them. */
export const MOBILE_PIN_MIN_LENGTH = 6
export const MOBILE_PIN_MAX_LENGTH = 12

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
  return null
}
