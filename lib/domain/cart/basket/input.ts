import { Prisma } from '@/app/generated/prisma/client'
import type { QuoteAddress } from '../quote/types'

/**
 * WHAT THE BASKET SERVICE TAKES FROM A CALLER, checked. Pure: no database. Every check adds its fault to a list and goes on, so that one refusal
 * names everything that is wrong. A fault holds a path and a code, never the entered value: not even an unknown key, which is caller text too.
 */

export const CART_FAULT_WHYS = [
  'required', // absent, null or empty where a value is needed
  'format', // the wrong type, a form that is not accepted, a control character or half of a surrogate pair
  'not_whole', // a number with a fraction
  'out_of_range',
  'too_long',
  'too_many',
  'unknown_key', // the object at `field` has a key that is not one of its own
  'unknown', // no record of that id can own a basket
  'not_enabled', // a currency that is not active
] as const
export type CartFaultWhy = (typeof CART_FAULT_WHYS)[number]

export type CartFault = { field: string; why: CartFaultWhy }

export const MAX_CART_LINES = 200
export const MAX_LINE_QUANTITY = 9999
export const MAX_CART_CODES = 20
/** The greatest length of a list as it is given: over it the list is refused as a whole, so that the faults of one call stay few. */
export const MAX_GIVEN = { lines: 1000, codes: 200 }
const MAX = { code: 64, name: 200, email: 254, phone: 50, businessId: 40, addressPart: 200, optionId: 200, productId: 200, customerId: 200 }
export { MAX as CART_TEXT_LIMITS }
/** A customer id that can be sent in the X-Cart-Customer header: visible ASCII, at most `MAX.customerId` characters. */
export const CUSTOMER_ID = new RegExp(`^[\\x21-\\x7e]{1,${MAX.customerId}}$`)

// Control characters, and a lone surrogate (with /u a whole pair is one character and does not match): the database refuses it or changes it.
const UNSTORABLE = /[\p{Cc}\p{Cs}]/u
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const MAX_CHANNEL = 32
const CHANNEL = new RegExp(`^[a-z][a-z0-9_-]{0,${MAX_CHANNEL - 1}}$`)
const ADDRESS_PARTS = ['state', 'postcode', 'city', 'line1', 'line2', 'company'] as const
export const ADDRESS_KEYS = ['country', ...ADDRESS_PARTS]
export const CONTACT_KEYS = ['name', 'email', 'phone']
export const LINE_KEYS = ['productId', 'quantity']

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The one rule of what may be stored as text, or looked up as an id. */
export const isStorableText = (value: unknown): value is string => typeof value === 'string' && !UNSTORABLE.test(value)

function keysAreOf(value: Record<string, unknown>, keys: readonly string[], field: string, faults: CartFault[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) faults.push({ field, why: 'unknown_key' })
}

/** The text trimmed; null where it is absent, empty or faulted. */
function optionalText(value: unknown, field: string, max: number, faults: CartFault[]): string | null {
  if (value === null || value === undefined) return null
  const trimmed = typeof value === 'string' ? value.trim() : null
  const why: CartFaultWhy | null = !isStorableText(trimmed) ? 'format' : [...trimmed].length > max ? 'too_long' : null
  if (why === null) return trimmed || null
  faults.push({ field, why })
  return null
}

function requiredText(value: unknown, field: string, max: number, faults: CartFault[]): string | null {
  const before = faults.length
  const text = optionalText(value, field, max, faults)
  if (text === null && faults.length === before) faults.push({ field, why: 'required' })
  return text
}

function wholeNumber(value: unknown, field: string, max: number, faults: CartFault[]): number | null {
  const why: CartFaultWhy | null =
    typeof value !== 'number' || !Number.isFinite(value) ? 'format' : !Number.isInteger(value) ? 'not_whole' : value < 1 || value > max ? 'out_of_range' : null
  if (why === null) return value as number
  faults.push({ field, why })
  return null
}

export function checkVersion(value: unknown, faults: CartFault[]): void {
  if (value === undefined || value === null) return void faults.push({ field: 'expectedVersion', why: 'required' })
  wholeNumber(value, 'expectedVersion', Number.MAX_SAFE_INTEGER, faults)
}

export function checkChannel(value: unknown, faults: CartFault[]): string {
  if (value === undefined) return 'web'
  const channel = typeof value === 'string' ? value.trim() : ''
  if (!CHANNEL.test(channel)) faults.push({ field: 'channel', why: 'format' })
  return channel
}

/** Who a new basket is for: a guest (no customer id) or a customer by id. Null where the owner is faulted. The kind alone decides. */
export function checkNewOwner(value: unknown, faults: CartFault[]): { customerId: string | null } | null {
  const owner: Record<string, unknown> = isObject(value) ? value : {}
  if (owner.kind === 'guest') return { customerId: null }
  if (owner.kind !== 'customer') {
    faults.push({ field: 'owner', why: 'format' })
    return null
  }
  const id = owner.customerId
  if (typeof id === 'string' && CUSTOMER_ID.test(id)) return { customerId: id }
  const why: CartFaultWhy = id === undefined || id === null || id === '' ? 'required' : typeof id === 'string' && id.length > MAX.customerId ? 'too_long' : 'format'
  faults.push({ field: 'customerId', why })
  return null
}

/** A currency code by its form; whether the currency is enabled is the service's question. */
export function checkCurrencyCode(value: unknown, faults: CartFault[]): string | null {
  const found: CartFault[] = []
  const code = requiredText(value, 'currency', 3, found)
  if (code !== null && /^[A-Z]{3}$/.test(code)) return code
  faults.push({ field: 'currency', why: found[0]?.why === 'required' ? 'required' : 'format' })
  return null
}

/** The list, or an empty one with its fault where it is no list or is longer than may be given. */
function givenList(value: unknown, field: keyof typeof MAX_GIVEN, faults: CartFault[]): unknown[] {
  const why: CartFaultWhy | null = !Array.isArray(value) ? 'format' : value.length > MAX_GIVEN[field] ? 'too_many' : null
  if (why === null) return value as unknown[]
  faults.push({ field, why })
  return []
}

/**
 * The lines with each product once, its quantities added, in the order of first appearance. A line whose quantity is faulted still counts its
 * product, and adds nothing to it, so that the bounds are judged in the same call.
 */
export function checkLines(value: unknown, faults: CartFault[]): { productId: string; quantity: number }[] {
  const merged = new Map<string, { quantity: number; line: number | null }>() // `line`: the first of the product with a quantity
  givenList(value, 'lines', faults).forEach((line: unknown, index) => {
    if (!isObject(line)) return void faults.push({ field: `lines.${index}`, why: 'format' })
    keysAreOf(line, LINE_KEYS, `lines.${index}`, faults)
    const productId = requiredText(line.productId, `lines.${index}.productId`, MAX.productId, faults)
    const quantity = wholeNumber(line.quantity, `lines.${index}.quantity`, MAX_LINE_QUANTITY, faults)
    if (productId === null) return
    const seen = merged.get(productId) ?? { quantity: 0, line: null }
    merged.set(productId, seen)
    if (quantity === null) return
    seen.quantity += quantity
    seen.line ??= index
  })
  for (const { quantity, line } of merged.values()) {
    if (quantity > MAX_LINE_QUANTITY) faults.push({ field: `lines.${line}.quantity`, why: 'out_of_range' })
  }
  if (merged.size > MAX_CART_LINES) faults.push({ field: 'lines', why: 'too_many' })
  return [...merged].map(([productId, { quantity }]) => ({ productId, quantity }))
}

/** The codes, each once without regard to case, as first written. A faulted text still counts towards the bound. */
function checkCodes(value: unknown, faults: CartFault[]): string[] {
  const codes = new Map<string, string>()
  givenList(value, 'codes', faults).forEach((entry: unknown, index) => {
    requiredText(entry, `codes.${index}`, MAX.code, faults)
    const code = typeof entry === 'string' ? entry.trim() : ''
    if (code !== '' && !codes.has(code.toLowerCase())) codes.set(code.toLowerCase(), code)
  })
  if (codes.size > MAX_CART_CODES) faults.push({ field: 'codes', why: 'too_many' })
  return [...codes.values()]
}

function checkAddress(value: unknown, field: string, faults: CartFault[]): Prisma.InputJsonObject | typeof Prisma.DbNull {
  if (value === null) return Prisma.DbNull
  if (!isObject(value)) {
    faults.push({ field, why: 'format' })
    return Prisma.DbNull
  }
  keysAreOf(value, ADDRESS_KEYS, field, faults)
  const before = faults.length
  const country = requiredText(value.country, `${field}.country`, MAX.addressPart, faults)
  if (faults.length === before && !/^[A-Z]{2}$/.test(country!)) faults.push({ field: `${field}.country`, why: 'format' })
  const address: Record<string, string | null> = { country }
  for (const part of ADDRESS_PARTS) {
    if (value[part] !== undefined) address[part] = optionalText(value[part], `${field}.${part}`, MAX.addressPart, faults)
  }
  return address
}

/** A stored address, or null where the Json of the row does not have the shape of one: reading a basket must not fail on it. */
export function storedAddress(json: unknown): QuoteAddress | null {
  if (!isObject(json) || typeof json.country !== 'string') return null
  const fits = Object.entries(json).every(([key, value]) => key === 'country' || (ADDRESS_PARTS.some((part) => part === key) && (value === null || typeof value === 'string')))
  return fits ? (json as QuoteAddress) : null
}

/** The contact as a whole: what is left out of it is cleared. */
function checkContact(value: unknown, faults: CartFault[]) {
  if (!isObject(value)) {
    faults.push({ field: 'contact', why: 'format' })
    return {}
  }
  keysAreOf(value, CONTACT_KEYS, 'contact', faults)
  const contactName = optionalText(value.name, 'contact.name', MAX.name, faults)
  const contactEmail = optionalText(value.email, 'contact.email', MAX.email, faults)
  if (contactEmail !== null && !EMAIL.test(contactEmail)) faults.push({ field: 'contact.email', why: 'format' })
  const contactPhone = optionalText(value.phone, 'contact.phone', MAX.phone, faults)
  return { contactName, contactEmail, contactPhone }
}

export const PATCH_KEYS = ['currency', 'customerType', 'vatNumber', 'eori', 'contact', 'shipTo', 'billTo', 'codes', 'shippingOptionId']

/** The columns a patch of `updateCart` writes. A key that is absent or undefined is left as it is. */
export function checkPatch(value: unknown, faults: CartFault[]): Prisma.CartUpdateInput {
  if (!isObject(value)) {
    faults.push({ field: 'patch', why: 'format' })
    return {}
  }
  keysAreOf(value, PATCH_KEYS, 'patch', faults)
  const data: Prisma.CartUpdateInput = {}
  if (value.currency !== undefined) data.currency = checkCurrencyCode(value.currency, faults) ?? undefined
  if (value.customerType !== undefined) {
    if (value.customerType === 'private' || value.customerType === 'business') data.customerType = value.customerType
    else faults.push({ field: 'customerType', why: value.customerType === null ? 'required' : 'format' })
  }
  if (value.vatNumber !== undefined) data.vatNumber = optionalText(value.vatNumber, 'vatNumber', MAX.businessId, faults)
  if (value.eori !== undefined) data.eori = optionalText(value.eori, 'eori', MAX.businessId, faults)
  if (value.contact !== undefined) Object.assign(data, checkContact(value.contact, faults))
  if (value.shipTo !== undefined) data.shipTo = checkAddress(value.shipTo, 'shipTo', faults)
  if (value.billTo !== undefined) data.billTo = checkAddress(value.billTo, 'billTo', faults)
  if (value.codes !== undefined) data.codes = checkCodes(value.codes, faults)
  if (value.shippingOptionId !== undefined) data.shippingOptionId = optionalText(value.shippingOptionId, 'shippingOptionId', MAX.optionId, faults)
  return data
}
