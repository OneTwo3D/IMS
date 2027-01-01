import { z } from 'zod'

import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { canonicalJson } from '@/lib/first-load/snapshot'
import { SHOP_LOCALES, type ShopLocale } from '../copy/types'
import { attributeText, done, heldByWoo, id, invalid, labels, lockRows, log, products, refuse, settle, taxonomyHeld, transaction, imsMaster, isImport, keptByIms, mastersIn, taxonomyGate, type Door, type TaxonomyResult } from './common'

/**
 * ATTRIBUTES, their values, and what a product holds of them. An attribute has a type, and a product's assignment holds exactly the thing that fits it (also a database check):
 * `list` values (one row each), `text` per language, `number` (the unit is the attribute's), `yes_no`, `product` (a link to another product; deleting that product deletes the assignment).
 * Nothing about a particular attribute is written into the code.
 */
export const ATTRIBUTE_TYPES = ['list', 'text', 'number', 'yes_no', 'product'] as const
export type AttributeType = (typeof ATTRIBUTE_TYPES)[number]
export const SWATCH_KINDS = ['none', 'colour', 'image'] as const
export type SwatchKind = (typeof SWATCH_KINDS)[number]
type Labels = Partial<Record<ShopLocale, string>>

/** A code is the key other systems know it by: lower case, no spaces. The import makes it from the English label (import/options.ts), not from the shop's slug. */
const code = z.string().regex(/^[a-z0-9_%-]{1,200}$/, 'lower case a-z, 0-9, hyphens and underscores, 1 to 200 characters')
const position = z.number().int().min(0).max(100_000)
export const attributeSchema = z.strictObject({
  id: id.optional(),
  code,
  label: labels,
  type: z.enum(ATTRIBUTE_TYPES),
  unit: z.string().max(40).nullable().default(null).transform((value) => value?.trim() || null),
  usedForVariations: z.boolean(),
  filterable: z.boolean(),
  swatchKind: z.enum(SWATCH_KINDS),
  position,
}).superRefine((value, context) => {
  // Only a list has values to choose between.
  if (value.type === 'list') return
  if (value.usedForVariations) context.addIssue({ code: 'custom', path: ['usedForVariations'], message: 'only a list of values can be used for variations' })
  if (value.swatchKind !== 'none') context.addIssue({ code: 'custom', path: ['swatchKind'], message: 'only a list of values has swatches' })
})
export const valueSchema = z.strictObject({
  id: id.optional(),
  attributeId: id,
  code,
  label: labels,
  swatchHex: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour is # and six hex digits').transform((value) => value.toLowerCase()).nullable().default(null),
  position: position.default(0),
})

export type AttributeInput = z.input<typeof attributeSchema>
export type AttributeValueInput = z.input<typeof valueSchema>

/**
 * Through the import's door an attribute that exists keeps what WooCommerce does not know (unit, filterable, the kind of swatch), the labels the import does not name, and, of the rest,
 * what the IMS masters. An import without an id takes the attribute that has the code, unless its English label is another one. `own`: the attribute is one a product names in its own words
 * (it has no term of the shop); it creates a row that is missing and changes none that is there, and names in `kept` where it differs.
 */
export async function saveAttribute(input: AttributeInput, userId: string | undefined, door: Door = 'person', own = false): Promise<TaxonomyResult<{ id: string; kept?: string[] }>> {
  const parsed = attributeSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { id: attributeId, ...data } = parsed.data
  const unit = data.type === 'number' ? data.unit : null
  let written: 'created' | 'updated' | null = null
  const result = await settle(() => transaction(async (tx): Promise<TaxonomyResult<{ id: string; kept?: string[] }>> => {
    written = null
    const masters = await mastersIn(tx)
    // FOR UPDATE: an assignment being made waits (it takes the row FOR SHARE), so "used" cannot change under this save.
    if (attributeId) await lockRows(tx, 'product_attributes', [attributeId], 'UPDATE')
    let current = attributeId ? await tx.productAttribute.findUnique({ where: { id: attributeId } }) : null
    if (attributeId && !current) return refuse('not_found', 'There is no such attribute.')
    let next = { ...data, unit }
    // A code that the IMS keeps is not the one to look for.
    const lookedFor = isImport(door) && current && masters.taxonomy === 'ims' ? current.code : data.code
    const holder = await tx.productAttribute.findUnique({ where: { code: lookedFor } })
    const sameAs = (row: NonNullable<typeof holder>) => canonicalJson({ code: row.code, label: row.label, type: row.type, unit: row.unit, usedForVariations: row.usedForVariations, filterable: row.filterable, swatchKind: row.swatchKind, position: row.position }) === canonicalJson(next)
    if (holder && holder.id !== current?.id) {
      const taken = () => refuse('name_taken', `There is already an attribute with the code ${data.code}.`)
      if (attributeId || (!isImport(door) && !sameAs(holder))) return taken()
      // Taken by its code: locked as a given id is, and read again, so that nothing is written over a save made meanwhile.
      await lockRows(tx, 'product_attributes', [holder.id], 'UPDATE')
      current = await tx.productAttribute.findUnique({ where: { id: holder.id } })
      if (!current || current.code !== data.code) return refuse('busy', 'Not saved: the attribute was changed in the meantime. The save can be repeated.')
      if (!isImport(door) && !sameAs(current)) return taken()
      const other = isImport(door) ? otherLabel(current.label as Labels, data.label) : null
      if (other) return refuse('name_taken', `There is already an attribute with the code ${data.code} named ${other}, so ${data.label.en} is not imported over it.`)
      if (isImport(door) && own) {
        const settings = current.type !== data.type || current.usedForVariations !== data.usedForVariations || current.position !== data.position
        return { ok: true, value: keptAs(current.id, current.label as Labels, data.label, settings) }
      }
    }
    if (current && isImport(door)) {
      const swatchKind = data.type === 'list' ? (current.swatchKind as SwatchKind) : 'none'
      next = { ...next, unit: data.type === 'number' ? current.unit : null, filterable: current.filterable, swatchKind, label: { ...(current.label as Labels), ...data.label } }
    }
    if (current && sameAs(current)) return { ok: true, value: { id: current.id } }
    let values = { ...next, label: next.label as Prisma.InputJsonValue }
    const onlyOtherLanguages = current && canonicalJson({ ...current, label: null, createdAt: null, updatedAt: null }) === canonicalJson({ ...current, ...values, label: null, createdAt: null, updatedAt: null })
    const changedLanguages = SHOP_LOCALES.filter((locale) => (current?.label as Labels | undefined)?.[locale] !== next.label[locale])
    const kept: string[] = []
    if (!isImport(door)) {
      const held = heldByWoo(masters, !onlyOtherLanguages, changedLanguages)
      if (held) return held
    } else {
      const ims = keptByIms(masters, !onlyOtherLanguages, changedLanguages)
      if (ims.shared && !current) return imsMaster()
      const label: Labels = { ...next.label }
      for (const locale of ims.languages) {
        const stored = (current?.label as Labels | undefined)?.[locale]
        if (stored === undefined) delete label[locale]
        else label[locale] = stored
        kept.push(locale)
      }
      if (ims.shared && !onlyOtherLanguages) {
        next = { ...next, code: current!.code, type: current!.type as AttributeType, unit: current!.unit, usedForVariations: current!.usedForVariations, position: current!.position }
        kept.push('settings')
      }
      next = { ...next, label }
      if (current && sameAs(current)) return { ok: true, value: { id: current.id, kept } }
      values = { ...next, label: label as Prisma.InputJsonValue }
    }
    if (current && (current.code !== next.code || current.type !== next.type || current.usedForVariations !== next.usedForVariations)) {
      const used = await usedBy(tx, { attributeId: current.id })
      if (used > 0) return refuse('in_use', `The code, the type and the use for variations cannot change: the attribute is in use by ${products(used)}.`)
      if (current.type !== next.type && (await tx.productAttributeValue.count({ where: { attributeId: current.id } })) > 0) {
        return refuse('in_use', 'The type cannot change while the attribute has values.')
      }
    }
    const saved = current ? await tx.productAttribute.update({ where: { id: current.id }, data: values }) : await tx.productAttribute.create({ data: values })
    written = current ? 'updated' : 'created'
    return { ok: true, value: { id: saved.id, ...(kept.length > 0 ? { kept } : {}) } }
  }))
  if (result.ok && written) await log({ entityType: 'SETTING', entityId: result.value.id, action: written, description: `Saved product attribute: ${data.code}`, userId })
  return result
}

async function usedBy(tx: Prisma.TransactionClient, where: Prisma.ProductAttributeAssignmentWhereInput): Promise<number> {
  return (await tx.productAttributeAssignment.findMany({ where, distinct: ['productId'], select: { productId: true } })).length
}

export async function deleteAttribute(attributeId: string, userId: string): Promise<TaxonomyResult<void>> {
  const held = await taxonomyHeld()
  if (held) return held
  let deleted: string | null = null
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    deleted = null
    if ((await lockRows(tx, 'product_attributes', [String(attributeId)], 'UPDATE')).length === 0) return done
    const used = await usedBy(tx, { attributeId })
    if (used > 0) return refuse('in_use', `Not deleted: the attribute is in use by ${products(used)}.`)
    deleted = (await tx.productAttribute.delete({ where: { id: attributeId } })).code
    return done
  })
  if (deleted !== null) await log({ entityType: 'SETTING', entityId: attributeId, action: 'deleted', description: `Deleted product attribute: ${deleted}`, userId })
  return result
}

/** An English label that is not the one asked for, compared without surrounding space and letter case. */
const otherLabel = (stored: Labels, asked: Labels) => (stored.en && stored.en.trim().toLowerCase() !== asked.en?.trim().toLowerCase() ? stored.en : null)

/** What a row that was not touched differs in from what was asked: the languages, and `settings` for the rest. */
function keptAs(rowId: string, stored: Labels, asked: Labels, settings: boolean): { id: string; kept?: string[] } {
  const kept: string[] = [...SHOP_LOCALES.filter((locale) => asked[locale] !== undefined && asked[locale] !== stored[locale]), ...(settings ? ['settings'] : [])]
  return { id: rowId, ...(kept.length > 0 ? { kept } : {}) }
}

/** Through the import's door: as `saveAttribute` (`own`: the value has no term of the shop); a colour the import does not give stays. */
export async function saveAttributeValue(input: AttributeValueInput, userId: string | undefined, door: Door = 'person', own = false): Promise<TaxonomyResult<{ id: string; kept?: string[] }>> {
  const parsed = valueSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { id: valueId, attributeId, ...data } = parsed.data
  let written: 'created' | 'updated' | null = null
  const result = await settle(() => transaction(async (tx): Promise<TaxonomyResult<{ id: string; kept?: string[] }>> => {
    written = null
    const masters = await mastersIn(tx)
    await lockRows(tx, 'product_attributes', [attributeId], 'SHARE')
    const attribute = await tx.productAttribute.findUnique({ where: { id: attributeId } })
    if (!attribute) return refuse('not_found', 'There is no such attribute.')
    if (attribute.type !== 'list') return refuse('invalid', 'Only an attribute of the type list has values.')
    // FOR UPDATE: an assignment of this value waits, so its code cannot change while it comes into use.
    if (valueId) await lockRows(tx, 'product_attribute_values', [valueId], 'UPDATE')
    let current = valueId ? await tx.productAttributeValue.findUnique({ where: { id: valueId } }) : null
    if (valueId && current?.attributeId !== attributeId) return refuse('not_found', 'There is no such value.')
    const lookedFor = isImport(door) && current && masters.taxonomy === 'ims' ? current.code : data.code
    const holder = await tx.productAttributeValue.findUnique({ where: { attributeId_code: { attributeId, code: lookedFor } } })
    let next = data
    const sameAs = (row: NonNullable<typeof holder>) => canonicalJson({ code: row.code, label: row.label, swatchHex: row.swatchHex, position: row.position }) === canonicalJson(next)
    if (holder && holder.id !== current?.id) {
      const taken = () => refuse('name_taken', `The attribute already has a value with the code ${data.code}.`)
      if (valueId || (!isImport(door) && !sameAs(holder))) return taken()
      // As for an attribute: locked, and read again.
      await lockRows(tx, 'product_attribute_values', [holder.id], 'UPDATE')
      current = await tx.productAttributeValue.findUnique({ where: { id: holder.id } })
      if (!current || current.code !== data.code) return refuse('busy', 'Not saved: the value was changed in the meantime. The save can be repeated.')
      if (!isImport(door) && !sameAs(current)) return taken()
      const other = isImport(door) ? otherLabel(current.label as Labels, data.label) : null
      if (other) return refuse('name_taken', `The attribute already has a value with the code ${data.code} named ${other}, so ${data.label.en} is not imported over it.`)
      if (isImport(door) && own) {
        const settings = current.position !== data.position || (data.swatchHex !== null && current.swatchHex !== data.swatchHex)
        return { ok: true, value: keptAs(current.id, current.label as Labels, data.label, settings) }
      }
    }
    if (current && isImport(door)) {
      next = { ...data, swatchHex: data.swatchHex ?? current.swatchHex, label: { ...(current.label as Labels), ...data.label } }
    }
    if (current && sameAs(current)) return { ok: true, value: { id: current.id } }
    const shared = !current || current.code !== next.code || current.swatchHex !== next.swatchHex || current.position !== next.position
    const changedLanguages = SHOP_LOCALES.filter((locale) => (current?.label as Labels | undefined)?.[locale] !== next.label[locale])
    const kept: string[] = []
    if (!isImport(door)) {
      const held = heldByWoo(masters, shared, changedLanguages)
      if (held) return held
    } else {
      const ims = keptByIms(masters, shared, changedLanguages)
      if (ims.shared && !current) return imsMaster()
      const label: Labels = { ...next.label }
      for (const locale of ims.languages) {
        const stored = (current?.label as Labels | undefined)?.[locale]
        if (stored === undefined) delete label[locale]
        else label[locale] = stored
        kept.push(locale)
      }
      next = { ...next, label }
      if (ims.shared && shared) {
        next = { ...next, code: current!.code, swatchHex: current!.swatchHex, position: current!.position }
        kept.push('settings')
      }
      if (current && sameAs(current)) return { ok: true, value: { id: current.id, kept } }
    }
    // Decided on what would be written, after what the IMS keeps is taken out.
    if (current && current.code !== next.code) {
      const used = await usedBy(tx, { valueId: current.id })
      if (used > 0) return refuse('in_use', `The code cannot change: the value is in use by ${products(used)}.`)
    }
    const values = { ...next, label: next.label as Prisma.InputJsonValue }
    const saved = current
      ? await tx.productAttributeValue.update({ where: { id: current.id }, data: values })
      : await tx.productAttributeValue.create({ data: { ...values, attributeId } })
    written = current ? 'updated' : 'created'
    return { ok: true, value: { id: saved.id, ...(kept.length > 0 ? { kept } : {}) } }
  }))
  if (result.ok && written) await log({ entityType: 'SETTING', entityId: result.value.id, action: written, description: `Saved product attribute value: ${data.code}`, userId })
  return result
}

export async function deleteAttributeValue(valueId: string, userId: string): Promise<TaxonomyResult<void>> {
  const held = await taxonomyHeld()
  if (held) return held
  let deleted: string | null = null
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    deleted = null
    if ((await lockRows(tx, 'product_attribute_values', [String(valueId)], 'UPDATE')).length === 0) return done
    const used = await usedBy(tx, { valueId })
    if (used > 0) return refuse('in_use', `Not deleted: the value is in use by ${products(used)}.`)
    deleted = (await tx.productAttributeValue.delete({ where: { id: valueId } })).code
    return done
  })
  if (deleted !== null) await log({ entityType: 'SETTING', entityId: valueId, action: 'deleted', description: `Deleted product attribute value: ${deleted}`, userId })
  return result
}

/** One thing held: an attribute, and for a list the value. */
export type Held = { attributeId: string; valueId: string | null }

/** What a product, its parent and its variants hold, as the guard compares it. */
export type VariantAttributes = {
  /** The product is a variant of another. */
  variant: boolean
  held: readonly Held[]
  /** The attributes that are used for variations. */
  forVariations: readonly string[]
  /** What variants of this product hold, with the number of variants. */
  carriedByVariants: readonly (Held & { variants: number })[]
  /** What the parent of a variant holds. */
  parentHeld: readonly Held[]
}

export type VariationVerdict = { ok: true } | { ok: false; why: string; reason: 'emptied' | 'carried' | 'not_on_parent'; valueId: string | null; variants: number }

/**
 * WooCommerce deletes what a variation save does not send (the shop's variation-attribute-guard module). Here a save leaves what it does not name, and for an attribute used for variations:
 * a variant cannot empty it; a variant takes only a value its parent has; and a parent keeps every value one of its variants carries. `why` is the attribute's id.
 */
export function variationAttributeGuard(before: VariantAttributes, after: VariantAttributes): VariationVerdict {
  const guarded = (row: Held) => before.forVariations.includes(row.attributeId)
  const among = (rows: readonly Held[], wanted: Held) => rows.some((row) => row.attributeId === wanted.attributeId && row.valueId === wanted.valueId)
  const no = (reason: 'emptied' | 'carried' | 'not_on_parent', row: Held, variants = 0): VariationVerdict => ({ ok: false, why: row.attributeId, reason, valueId: row.valueId, variants })
  if (before.variant) {
    const emptied = before.held.find((row) => guarded(row) && !after.held.some((kept) => kept.attributeId === row.attributeId))
    if (emptied) return no('emptied', emptied)
    const foreign = after.held.find((row) => guarded(row) && !among(before.held, row) && !among(before.parentHeld, row))
    if (foreign) return no('not_on_parent', foreign)
  }
  const carried = before.carriedByVariants.find((row) => guarded(row) && among(before.held, row) && !among(after.held, row))
  return carried ? no('carried', carried, carried.variants) : { ok: true }
}

const assignmentSchema = z.array(z.strictObject({
  attributeId: id,
  valueId: id.optional(),
  text: z.partialRecord(z.enum(SHOP_LOCALES), z.string()).optional(),
  number: z.union([z.number(), z.string()]).optional(),
  yesNo: z.boolean().optional(),
  linkedProductId: id.optional(),
})).max(2000)

export type AttributeAssignmentInput = z.input<typeof assignmentSchema>[number]
type Row = { attributeId: string; attributeType: AttributeType; valueId: string | null; text: Labels | null; number: string | null; yesNo: boolean | null; linkedProductId: string | null }

const HOLDS: Record<AttributeType, keyof AttributeAssignmentInput> = { list: 'valueId', text: 'text', number: 'number', yes_no: 'yesNo', product: 'linkedProductId' }
/** NUMERIC(18, 6). */
const DECIMAL = /^-?\d{1,12}(\.\d{1,6})?$/
const rowKey = (row: Row) => `${row.attributeId}\n${row.valueId ?? ''}`
const canonicalRows = (rows: readonly Row[]) => canonicalJson([...rows].sort((a, b) => (rowKey(a) < rowKey(b) ? -1 : 1)))

/** One entry of a save as the row it becomes, `'empty'` for an entry that only names the attribute, or why it is refused. */
function toRow(entry: AttributeAssignmentInput, attribute: { code: string; type: string }, productId: string): Row | 'empty' | string {
  const type = attribute.type as AttributeType
  const given = Object.entries(entry).filter(([key, value]) => key !== 'attributeId' && value !== undefined)
  if (given.length === 0) return 'empty'
  if (given.length > 1 || given[0]![0] !== HOLDS[type]) return `${attribute.code}: an attribute of the type ${type} holds ${HOLDS[type]} and nothing else`
  const row: Row = { attributeId: entry.attributeId, attributeType: type, valueId: null, text: null, number: null, yesNo: null, linkedProductId: null }
  if (type === 'list') return { ...row, valueId: entry.valueId! }
  if (type === 'yes_no') return { ...row, yesNo: entry.yesNo! }
  if (type === 'number') {
    const number = String(entry.number).trim()
    return DECIMAL.test(number) ? { ...row, number: new Prisma.Decimal(number).toFixed() } : `${attribute.code}: ${number} is not a number with at most 6 decimals`
  }
  if (type === 'product') return entry.linkedProductId === productId ? `${attribute.code}: a product cannot be linked to itself` : { ...row, linkedProductId: entry.linkedProductId! }
  const text = attributeText.safeParse(entry.text)
  return text.success ? { ...row, text: text.data } : `${attribute.code}: ${text.error.issues.map((issue) => issue.message).join(', ')}`
}

/**
 * The attributes NAMED here get exactly what is given for them; an entry with nothing but the attribute empties it; an attribute that is not named stays as it is.
 * Several entries of one list attribute are its values. `expected`: what the screen showed of the attributes named, in the same shape; where the product holds something else of them by
 * now, nothing is written.
 */
export async function setProductAttributes(productId: string, assignments: AttributeAssignmentInput[], userId: string | undefined, door: Door = 'person', expected?: readonly AttributeAssignmentInput[]): Promise<TaxonomyResult<void>> {
  const parsed = assignmentSchema.safeParse(assignments)
  if (!parsed.success) return invalid(parsed.error)
  // What the screen showed is read like what is to be stored: it comes from the browser too.
  const seen = expected === undefined ? null : assignmentSchema.safeParse(expected)
  if (seen && !seen.success) return invalid(seen.error)
  const named = [...new Set(parsed.data.map((entry) => entry.attributeId))].sort()
  const gate = await taxonomyGate(door)
  if (gate.now) return gate.now
  let changed = false
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    changed = false
    await lockRows(tx, 'product_attributes', named, 'SHARE')
    await lockRows(tx, 'product_attribute_values', parsed.data.flatMap((entry) => entry.valueId ?? []), 'KEY SHARE')
    await lockRows(tx, 'products', parsed.data.flatMap((entry) => (entry.linkedProductId && entry.linkedProductId !== productId ? [entry.linkedProductId] : [])), 'KEY SHARE')
    // A variant and its parent are judged together: the parent's row first, then the product's own.
    const family = await tx.product.findUnique({ where: { id: String(productId) }, select: { parentId: true } })
    if (!family) return refuse('not_found', 'There is no such product.')
    if (family.parentId) await lockRows(tx, 'products', [family.parentId], 'NO KEY UPDATE')
    if ((await lockRows(tx, 'products', [productId], 'NO KEY UPDATE')).length === 0) return refuse('not_found', 'There is no such product.')
    const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { parentId: true } })
    if (product.parentId !== family.parentId) return refuse('busy', 'Not saved: the product was moved to another parent in the meantime. The save can be repeated.')

    const attributes = new Map((await tx.productAttribute.findMany({ where: { id: { in: named } } })).map((row) => [row.id, row]))
    const valueIds = parsed.data.flatMap((entry) => entry.valueId ?? [])
    const values = new Map((await tx.productAttributeValue.findMany({ where: { id: { in: valueIds } } })).map((row) => [row.id, row.attributeId]))
    const linkedIds = parsed.data.flatMap((entry) => entry.linkedProductId ?? [])
    const linked = new Set((await tx.product.findMany({ where: { id: { in: linkedIds } }, select: { id: true } })).map((row) => row.id))

    const wanted = new Map<string, Row>()
    for (const entry of parsed.data) {
      const attribute = attributes.get(entry.attributeId)
      if (!attribute) return refuse('invalid', 'One of the attributes does not exist.')
      const row = toRow(entry, attribute, productId)
      if (row === 'empty') continue
      if (typeof row === 'string') return refuse('invalid', row)
      if (row.valueId !== null && values.get(row.valueId) !== row.attributeId) return refuse('invalid', `${attribute.code}: there is no such value.`)
      if (row.linkedProductId !== null && !linked.has(row.linkedProductId)) return refuse('invalid', `${attribute.code}: there is no such product to link.`)
      const before = wanted.get(rowKey(row))
      if (before && canonicalJson(before) !== canonicalJson(row)) return refuse('invalid', `${attribute.code}: given more than once.`)
      wanted.set(rowKey(row), row)
    }

    const stored = await tx.productAttributeAssignment.findMany({ where: { productId, attributeId: { in: named } } })
    const current: Row[] = stored.map((row) => ({
      attributeId: row.attributeId, attributeType: row.attributeType as AttributeType, valueId: row.valueId, text: row.text as Labels | null,
      number: row.number?.toFixed() ?? null, yesNo: row.yesNo, linkedProductId: row.linkedProductId,
    }))
    const unchanged = canonicalRows(current) === canonicalRows([...wanted.values()])
    if (seen && !unchanged) {
      const shown = seen.data.map((entry) => {
        const attribute = attributes.get(entry.attributeId)
        return attribute ? toRow(entry, attribute, productId) : 'gone'
      }).filter((row) => row !== 'empty')
      if (shown.some((row) => typeof row === 'string') || canonicalRows(shown as Row[]) !== canonicalRows(current)) {
        return refuse('conflict', 'The attributes have changed since they were read. Nothing was saved.')
      }
    }
    // Any product under a parent is a variant of it: a bundle or a manufactured one too.
    const variant = product.parentId !== null
    const children = await tx.productAttributeAssignment.findMany({ where: { attributeId: { in: named }, product: { parentId: productId } }, select: { attributeId: true, valueId: true } })
    const parents = variant ? await tx.productAttributeAssignment.findMany({ where: { productId: product.parentId!, attributeId: { in: named } }, select: { attributeId: true, valueId: true } }) : []
    const carried = new Map<string, Held & { variants: number }>()
    for (const row of children) {
      const key = `${row.attributeId}\n${row.valueId ?? ''}`
      carried.set(key, { attributeId: row.attributeId, valueId: row.valueId, variants: (carried.get(key)?.variants ?? 0) + 1 })
    }
    const state: VariantAttributes = {
      variant,
      held: stored.map(({ attributeId, valueId }) => ({ attributeId, valueId })),
      forVariations: named.filter((attributeId) => attributes.get(attributeId)?.usedForVariations),
      carriedByVariants: [...carried.values()],
      parentHeld: parents,
    }
    const verdict = variationAttributeGuard(state, { ...state, held: [...wanted.values()] })
    if (!verdict.ok) {
      const code = attributes.get(verdict.why)!.code
      const value = verdict.valueId === null ? null : await tx.productAttributeValue.findUnique({ where: { id: verdict.valueId }, select: { code: true, label: true } })
      const what = value ? `the value ${(value.label as Labels).en ?? value.code} of ${code}` : code
      const why = verdict.reason === 'emptied'
        ? `${code} is used for variations and this variant holds a value of it`
        : verdict.reason === 'carried'
          ? `${verdict.variants} variant${verdict.variants === 1 ? ' carries' : 's carry'} ${what}, so the parent keeps it`
          : `the parent of this variant does not have ${what}`
      return refuse('variation_guard', `Not saved: ${why}.`)
    }

    if (unchanged) return done
    const barred = await gate.onChange(tx)
    if (barred) return barred
    await tx.productAttributeAssignment.deleteMany({ where: { productId, attributeId: { in: named } } })
    await tx.productAttributeAssignment.createMany({
      data: [...wanted.values()].map((row) => ({ ...row, productId, text: (row.text as Prisma.InputJsonValue | null) ?? Prisma.DbNull })),
    })
    changed = true
    return done
  })
  if (changed) await log({ entityType: 'PRODUCT', entityId: productId, action: 'updated', description: 'Set attributes of the product', userId })
  return result
}

export type AttributeValueView = { id: string; code: string; label: Labels; swatchHex: string | null; swatchMissing: boolean; position: number; productCount: number }
export type AttributeView = {
  id: string; code: string; label: Labels; type: AttributeType; unit: string | null; usedForVariations: boolean; filterable: boolean; swatchKind: SwatchKind; position: number
  productCount: number; values: AttributeValueView[]
}

export async function listAttributes(): Promise<AttributeView[]> {
  const [rows, counts] = await Promise.all([
    db.productAttribute.findMany({ orderBy: [{ position: 'asc' }, { id: 'asc' }], include: { values: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } } }),
    db.$queryRaw<{ attributeId: string; valueId: string | null; products: number }[]>`
      SELECT "attributeId", "valueId", COUNT(DISTINCT "productId")::int AS "products" FROM "product_attribute_assignments" GROUP BY GROUPING SETS (("attributeId"), ("attributeId", "valueId"))`,
  ])
  const used = new Map(counts.map((row) => [`${row.attributeId}\n${row.valueId ?? ''}`, row.products]))
  // The grouping of a whole attribute and its rows without a value share a key: the larger is the whole.
  const whole = new Map<string, number>()
  for (const row of counts) if (row.valueId === null) whole.set(row.attributeId, Math.max(whole.get(row.attributeId) ?? 0, row.products))
  return rows.map((row) => ({
    id: row.id, code: row.code, label: row.label as Labels, type: row.type as AttributeType, unit: row.unit, usedForVariations: row.usedForVariations,
    filterable: row.filterable, swatchKind: row.swatchKind as SwatchKind, position: row.position, productCount: whole.get(row.id) ?? 0,
    values: row.values.map((value) => ({
      id: value.id, code: value.code, label: value.label as Labels, swatchHex: value.swatchHex, position: value.position,
      // A picture swatch cannot be uploaded yet, so it always shows as missing until one is there.
      swatchMissing: (row.swatchKind === 'colour' && !value.swatchHex) || (row.swatchKind === 'image' && !value.swatchMediaKey),
      productCount: used.get(`${row.id}\n${value.id}`) ?? 0,
    })),
  }))
}
