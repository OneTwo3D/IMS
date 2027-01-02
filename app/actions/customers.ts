'use server'

import { revalidatePath } from 'next/cache'
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { csvDiagnosticsErrors, parseCsvDiagnosed, parseCsvValidated } from '@/lib/csv'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { eraseCustomerClusterPersonalData } from '@/lib/domain/erasure/cluster-erasure'
import { openWarehouseOrdersWarning } from '@/lib/domain/erasure/warehouse-obligations'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { orderTurnoverBase, REFUND_TURNOVER_SELECT, sumTurnover, type TurnoverBound } from '@/lib/domain/sales/customer-turnover'
import { emailChangeRefusedByOpenErasure, EMAIL_EDIT_REFUSED_ERROR, CONTACT_CHANGED_ERROR, CSV_CONTACT_CHANGED_NOTE } from '@/lib/domain/erasure/cluster-erasure-control'
import { createStorefrontErasureStep } from '@/lib/domain/erasure/storefront-erasure'
import { toIsoCountryCode } from '@/lib/countries'
import {
  createCsvImportExecutionResult,
  createCsvImportPreviewResult,
  getCsvImportMode,
  isCsvImportDryRunMode,
  withCsvCommentRowsNotice,
  runCsvImportMutation,
  type CsvImportActionResult,
} from '@/lib/csv-import'
import { INVALID_CUSTOMER_EMAIL_ERROR, isAcceptableCustomerEmail } from '@/lib/customers/email'
import { customerSearchWhere } from '@/lib/domain/lists/directory-search'
import { escapeLikePattern } from '@/lib/domain/lists/order-list-query'

const ANONYMISED_CUSTOMER_REFUSAL = 'This customer has been anonymised and cannot be changed'
const MAX_IMPORT_BYTES = 10 * 1024 * 1024
const MAX_IMPORT_ROWS = 10_000

export type AddressData = {
  line1?: string
  line2?: string
  city?: string
  county?: string
  postcode?: string
  country?: string
}

export type CustomerRow = {
  id: string
  firstName: string
  lastName: string
  fullName: string
  email: string | null
  phone: string | null
  company: string | null
  taxNumber: string | null
  billingAddress: AddressData | null
  shippingAddress: AddressData | null
  notes: string | null
  active: boolean
  orderCount: number
  lifetimeValueBase: number
  /** False when some invoiced order has refunds on an unproven or mixed basis, so turnover is an upper bound. */
  lifetimeValueUpperBound: boolean
  /** True when an unplaced credit is zero or negative, so the figure could be higher or lower (shown as \u2248). */
  lifetimeValueIndeterminate: boolean
  currentYearSalesBase: number
  /** The mark on `currentYearSalesBase`, from this year's orders only. */
  currentYearSalesBound: TurnoverBound
  lastOrderAt: string | null
  createdAt: string
  gdprAnonymisedAt: string | null
}

export type CustomerInput = {
  firstName: string
  lastName?: string
  email?: string
  phone?: string
  company?: string
  taxNumber?: string
  billingAddress?: AddressData
  shippingAddress?: AddressData
  notes?: string
}

function hasCsvValue(row: Record<string, string>, key: string): boolean {
  return typeof row[key] === 'string' && row[key].trim().length > 0
}

function mergeImportedAddress(
  row: Record<string, string>,
  prefix: 'billing' | 'shipping',
  existing: AddressData | null | undefined,
): AddressData | undefined {
  const merged: AddressData = { ...(existing ?? {}) }
  let touched = false
  for (const field of ['line1', 'line2', 'city', 'county', 'postcode', 'country'] as const) {
    const key = `${prefix}_${field}`
    if (hasCsvValue(row, key)) {
      merged[field] = row[key].trim()
      touched = true
    }
  }
  if (merged.country) {
    merged.country = toIsoCountryCode(merged.country) ?? merged.country
  }
  return touched ? merged : undefined
}

function normalizeAddress(address: AddressData | null | undefined): AddressData | Prisma.InputJsonValue | typeof Prisma.JsonNull {
  if (!address) return Prisma.JsonNull

  const normalized: AddressData = {}
  for (const [key, value] of Object.entries(address)) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    if (key === 'country') {
      normalized.country = toIsoCountryCode(trimmed) ?? trimmed
      continue
    }
    normalized[key as keyof AddressData] = trimmed
  }

  return Object.keys(normalized).length > 0 ? normalized : Prisma.JsonNull
}

type TurnoverOrderInput = Parameters<typeof orderTurnoverBase>[0]

function mapCustomer(c: {
  id: string
  firstName: string
  lastName: string
  email: string | null
  phone: string | null
  company: string | null
  taxNumber: string | null
  billingAddress: unknown
  shippingAddress: unknown
  notes: string | null
  active: boolean
  createdAt: Date
  gdprAnonymisedAt: Date | null
  _count: { salesOrders: number }
  salesOrders?: (TurnoverOrderInput & { createdAt: Date })[]
}): CustomerRow {
  const currentYear = new Date().getFullYear()
  // Turnover: the shared invoiced basis, refunds netted (customer-turnover.ts).
  const revenueOrders = (c.salesOrders ?? []).flatMap((o) => {
    const t = orderTurnoverBase(o)
    return t ? [{ createdAt: o.createdAt, ...t }] : []
  })
  const lifetime = sumTurnover(revenueOrders)
  const thisYear = sumTurnover(revenueOrders.filter((o) => o.createdAt.getFullYear() === currentYear))
  const lastOrder = c.salesOrders?.length
    ? c.salesOrders.reduce((latest, o) => (o.createdAt > latest ? o.createdAt : latest), c.salesOrders[0].createdAt)
    : null

  return {
    id: c.id,
    firstName: c.firstName,
    lastName: c.lastName,
    fullName: [c.firstName, c.lastName].filter(Boolean).join(' '),
    email: c.email,
    phone: c.phone,
    company: c.company,
    taxNumber: c.taxNumber,
    billingAddress: c.billingAddress as AddressData | null,
    shippingAddress: c.shippingAddress as AddressData | null,
    notes: c.notes,
    active: c.active,
    orderCount: c._count.salesOrders,
    lifetimeValueBase: lifetime.value,
    lifetimeValueUpperBound: lifetime.bound === 'upper',
    lifetimeValueIndeterminate: lifetime.bound === 'indeterminate',
    currentYearSalesBase: thisYear.value,
    currentYearSalesBound: thisYear.bound,
    lastOrderAt: lastOrder?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
    gdprAnonymisedAt: c.gdprAnonymisedAt?.toISOString() ?? null,
  }
}

export async function getCustomers(activeOnly = true): Promise<CustomerRow[]> {
  await requireInternalUser()
  const rows = await db.customer.findMany({
    where: {
      archived: { not: true },
      ...(activeOnly ? { active: true } : {}),
    },
    orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
    include: {
      _count: { select: { salesOrders: true } },
      salesOrders: {
        select: {
          status: true, invoiceNumber: true, accountingInvoiceId: true, shoppingLinks: { select: { connector: true, handLinked: true } }, totalBase: true, createdAt: true,
          refunds: REFUND_TURNOVER_SELECT,
        },
      },
    },
  })
  return rows.map(mapCustomer)
}

export async function getCustomer(id: string): Promise<CustomerRow | null> {
  await requireInternalUser()
  const c = await db.customer.findUnique({
    where: { id },
    include: { _count: { select: { salesOrders: true } } },
  })
  return c ? mapCustomer(c) : null
}

/** What the sales order form needs of a customer: enough to tell duplicates apart, and nothing the customer pages do not show. */
export type OrderFormCustomer = Pick<CustomerRow, 'id' | 'fullName' | 'company' | 'email' | 'billingAddress' | 'shippingAddress' | 'orderCount'>

const ORDER_FORM_CUSTOMER_LIMIT = 20
const ORDER_FORM_CUSTOMER_QUERY_MAX = 80

const orderFormCustomerSelect = {
  id: true, firstName: true, lastName: true, company: true, email: true, billingAddress: true, shippingAddress: true,
  _count: { select: { salesOrders: true } },
} satisfies Prisma.CustomerSelect

// The same records the order form offered before: not archived, active, not anonymised.
const ORDER_FORM_CUSTOMER_WHERE = { archived: { not: true }, active: true, gdprAnonymisedAt: null } satisfies Prisma.CustomerWhereInput

function toOrderFormCustomer(c: Prisma.CustomerGetPayload<{ select: typeof orderFormCustomerSelect }>): OrderFormCustomer {
  return {
    id: c.id,
    fullName: [c.firstName, c.lastName].filter(Boolean).join(' '),
    company: c.company,
    email: c.email,
    billingAddress: c.billingAddress as AddressData | null,
    shippingAddress: c.shippingAddress as AddressData | null,
    orderCount: c._count.salesOrders,
  }
}

/** The order form's customer search: name, company, email or postcode. A blank query gives the first names. Capped. */
export async function searchOrderFormCustomers(query: string): Promise<OrderFormCustomer[]> {
  await requirePermission('sales.create')
  const q = (typeof query === 'string' ? query : '').replace(/\s+/g, ' ').trim().slice(0, ORDER_FORM_CUSTOMER_QUERY_MAX).trim()
  // A UK postcode typed without its space ("cb12ab") is also looked for with it.
  const spaced = /^[a-z]{1,2}\d[a-z\d]?\d[a-z]{2}$/i.test(q) ? `${q.slice(0, -3)} ${q.slice(-3)}` : null
  const postcodes = [q, ...(spaced ? [spaced] : [])].flatMap((value) => (['billingAddress', 'shippingAddress'] as const).map(
    (field): Prisma.CustomerWhereInput => ({ [field]: { path: ['postcode'], string_contains: escapeLikePattern(value), mode: 'insensitive' } }),
  ))
  const rows = await db.customer.findMany({
    where: { ...ORDER_FORM_CUSTOMER_WHERE, ...(q ? { OR: [...(customerSearchWhere(q).OR ?? []), ...postcodes] } : {}) },
    select: orderFormCustomerSelect,
    orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }],
    take: ORDER_FORM_CUSTOMER_LIMIT,
  })
  return rows.map(toOrderFormCustomer)
}

/** One customer for the order form (an existing record picked from the duplicate warning). Null when it cannot be chosen. */
export async function getOrderFormCustomer(id: string): Promise<OrderFormCustomer | null> {
  await requirePermission('sales.create')
  const row = await db.customer.findFirst({ where: { ...ORDER_FORM_CUSTOMER_WHERE, id: String(id) }, select: orderFormCustomerSelect })
  return row ? toOrderFormCustomer(row) : null
}

export type CustomerOrderRow = {
  id: string
  orderNumber: string | null
  status: string
  refundStatus: string
  currency: string
  totalForeign: number
  totalBase: number
  createdAt: string
  lineCount: number
}

export type CustomerDetail = CustomerRow & {
  orders: CustomerOrderRow[]
  totalTurnoverBase: number
  annualTurnoverBase: Record<string, number>
  /** The mark on each year's figure, from that year's orders only. */
  annualTurnoverBound: Record<string, TurnoverBound>
}

export async function getCustomerDetail(id: string): Promise<CustomerDetail | null> {
  await requireInternalUser()
  const c = await db.customer.findUnique({
    where: { id },
    include: {
      _count: { select: { salesOrders: true } },
      salesOrders: {
        select: {
          id: true,
          orderNumber: true,
          externalOrderNumber: true,
          status: true,
          refundStatus: true,
          invoiceNumber: true,
          accountingInvoiceId: true,
          shoppingLinks: { select: { connector: true, handLinked: true } },
          refunds: REFUND_TURNOVER_SELECT,
          currency: true,
          totalForeign: true,
          totalBase: true,
          createdAt: true,
          _count: { select: { lines: true } },
        },
        orderBy: { createdAt: 'desc' },
      },
    },
  })
  if (!c) return null

  const orders: CustomerOrderRow[] = c.salesOrders.map((so) => ({
    id: so.id,
    orderNumber: so.orderNumber ?? so.externalOrderNumber ?? so.id.slice(0, 8),
    status: so.status,
    refundStatus: so.refundStatus,
    currency: so.currency,
    totalForeign: Number(so.totalForeign),
    totalBase: Number(so.totalBase),
    createdAt: so.createdAt.toISOString(),
    lineCount: so._count.lines,
  }))

  // Turnover: the shared invoiced basis with refunds netted (customer-turnover.ts); drafts, cancelled
  // and un-invoiced orders are listed above but do not count.
  const turnoverOrders = c.salesOrders.flatMap((so) => {
    const t = orderTurnoverBase(so)
    return t ? [{ year: so.createdAt.getFullYear().toString(), ...t }] : []
  })
  const totalTurnoverBase = sumTurnover(turnoverOrders).value
  const annualTurnoverBase: Record<string, number> = {}
  const annualTurnoverBound: Record<string, TurnoverBound> = {}
  for (const year of new Set(turnoverOrders.map((o) => o.year))) {
    const annual = sumTurnover(turnoverOrders.filter((o) => o.year === year))
    annualTurnoverBase[year] = annual.value
    annualTurnoverBound[year] = annual.bound
  }

  return {
    ...mapCustomer(c),
    orders,
    totalTurnoverBase,
    annualTurnoverBase,
    annualTurnoverBound,
  }
}

/** A CHANGED email must be well formed. One stored before this check (an import, the shop) may be saved again unchanged with other edits. */
async function changesToInvalidEmail(customerId: string, { email: next }: Partial<CustomerInput>): Promise<boolean> {
  if (next === undefined || isAcceptableCustomerEmail(next)) return false
  const stored = await db.customer.findUnique({ where: { id: customerId }, select: { email: true } })
  return textKey(stored?.email) !== textKey(next)
}

export type CustomerDuplicate = { id: string; fullName: string; company: string | null; matchedOn: 'email' | 'name-and-postcode'; /** False: inactive, so a new order cannot take it. */ active: boolean }

const postcodeKey = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, '').toUpperCase()
const textKey = (value: string | null | undefined) => (value ?? '').trim().toLowerCase()

/**
 * Existing customers that look like the one about to be typed in: the same email, or the same name and a shared postcode. A WARNING for the
 * customer form only: nothing here blocks a create, and imports and the shop sync do not call it.
 */
export async function findCustomerDuplicates(input: CustomerInput): Promise<CustomerDuplicate[]> {
  await requirePermission('sales.create')
  const email = textKey(input.email)
  const firstName = (input.firstName ?? '').trim()
  const lastName = (input.lastName ?? '').trim()
  const postcodes = new Set([input.billingAddress?.postcode, input.shippingAddress?.postcode].map(postcodeKey).filter(Boolean))
  const byName = firstName !== '' && postcodes.size > 0
  if (!email && !byName) return []
  const rows = await db.customer.findMany({
    where: {
      archived: { not: true },
      gdprAnonymisedAt: null,
      OR: [
        ...(email ? [{ email: { equals: email, mode: 'insensitive' as const } }] : []),
        ...(byName ? [{ firstName: { equals: firstName, mode: 'insensitive' as const }, lastName: { equals: lastName, mode: 'insensitive' as const } }] : []),
      ],
    },
    select: { id: true, firstName: true, lastName: true, email: true, company: true, active: true, billingAddress: true, shippingAddress: true },
    orderBy: { createdAt: 'asc' },
    take: 200,
  })
  // Compared again here: a case-insensitive equals is an ILIKE, where "_" in an address is a wildcard.
  return rows.flatMap((row): CustomerDuplicate[] => {
    const sameEmail = email !== '' && textKey(row.email) === email
    const samePostcode = [row.billingAddress, row.shippingAddress].some((a) => postcodes.has(postcodeKey((a as AddressData | null)?.postcode)))
    const sameName = byName && textKey(row.firstName) === textKey(firstName) && textKey(row.lastName) === textKey(lastName) && samePostcode
    if (!sameEmail && !sameName) return []
    return [{ id: row.id, fullName: [row.firstName, row.lastName].filter(Boolean).join(' '), company: row.company, matchedOn: sameEmail ? 'email' : 'name-and-postcode', active: row.active }]
  }).slice(0, 5)
}

export async function createCustomer(input: CustomerInput): Promise<{ success: boolean; customer?: CustomerRow; error?: string }> {
  const session = await requirePermission('sales.create')
  try {
    if (!input.firstName?.trim()) return { success: false, error: 'First name is required' }
    if (!isAcceptableCustomerEmail(input.email ?? '')) return { success: false, error: INVALID_CUSTOMER_EMAIL_ERROR }
    // THE ROW AND ITS NAME-BEARING ACTIVITY RECORD COMMIT TOGETHER: an erasure that follows either finds both, and one that is
    // already running holds the customer lock this create has not yet been able to take (the row is new, so there is no race).
    const c = await db.$transaction(async (tx) => {
      const created = await tx.customer.create({
      data: {
        firstName: input.firstName,
        lastName: input.lastName || '',
        email: input.email?.trim() || null,
        phone: input.phone || null,
        company: input.company || null,
        taxNumber: input.taxNumber || null,
        billingAddress: normalizeAddress(input.billingAddress),
        shippingAddress: normalizeAddress(input.shippingAddress),
        notes: input.notes || null,
      },
      include: { _count: { select: { salesOrders: true } } },
      })
      await logActivityInTransaction(tx, { entityType: 'CUSTOMER', entityId: created.id, tag: 'sales', action: 'created', description: `Created customer: ${[input.firstName, input.lastName].filter(Boolean).join(' ')}`, userId: session.user.id ?? null })
      return created
    })
    revalidatePath('/sales/contacts')
    revalidatePath('/sales')
    return { success: true, customer: mapCustomer(c) }
  } catch (e) {
    await logActivity({ entityType: 'CUSTOMER', tag: 'sales', action: 'created', level: 'ERROR', description: `Failed to create customer: ${String(e)}` })
    return { success: false, error: String(e) }
  }
}

export async function updateCustomer(id: string, input: Partial<CustomerInput> & { active?: boolean }): Promise<{ success: boolean; error?: string }> {
  const session = await requirePermission('sales.create')
  try {
    if (await changesToInvalidEmail(id, input)) return { success: false, error: INVALID_CUSTOMER_EMAIL_ERROR }
    // CONDITIONAL WRITE: an anonymised customer is never written to, and the condition is part of the statement, so a
    // read that went stale between the page load and this save cannot slip through.
    // THE CONDITIONAL UPDATE AND THE NAME-BEARING ACTIVITY ROW COMMIT TOGETHER. The update takes the customer row lock and holds
    // it until the row exists, so an erasure either runs first (this updates nothing and writes nothing) or blocks on that lock
    // until the row is committed and then finds it, and scrubs it.
    const written = await db.$transaction(async (tx) => {
      // An email CHANGE is refused while an open person erasure covers, spared or held back this record: the storefront step compares the emails it sends with those of the spared and
      // held records, so the addresses must not move under it. Only a real change (new vs stored, trimmed, ignoring capitals) is looked at, and only then is the CRM identity lock taken.
      if (input.email !== undefined) {
        const verdict = await emailChangeRefusedByOpenErasure(tx, id, input.email)
        if (verdict === 'refused') return 'erasure-open' as const
        if (verdict === 'changed') return 'contact-changed' as const
      }
      const result = await tx.customer.updateMany({
      where: { id, gdprAnonymisedAt: null },
      data: {
        ...(input.firstName !== undefined && { firstName: input.firstName }),
        ...(input.lastName !== undefined && { lastName: input.lastName || '' }),
        ...(input.email !== undefined && { email: input.email || null }),
        ...(input.phone !== undefined && { phone: input.phone || null }),
        ...(input.company !== undefined && { company: input.company || null }),
        ...(input.taxNumber !== undefined && { taxNumber: input.taxNumber || null }),
        ...(input.billingAddress !== undefined && { billingAddress: normalizeAddress(input.billingAddress) }),
        ...(input.shippingAddress !== undefined && { shippingAddress: normalizeAddress(input.shippingAddress) }),
        ...(input.notes !== undefined && { notes: input.notes || null }),
        ...(input.active !== undefined && { active: input.active }),
      },
      })
      if (result.count > 0) {
        await logActivityInTransaction(tx, { entityType: 'CUSTOMER', entityId: id, tag: 'sales', action: 'updated', description: `Updated customer: ${input.firstName ?? ''}${input.lastName ? ' ' + input.lastName : ''}`.trim(), userId: session.user.id ?? null })
      }
      return result
    }, { maxWait: 10_000, timeout: 30_000 })
    if (written === 'erasure-open') return { success: false, error: EMAIL_EDIT_REFUSED_ERROR }
    if (written === 'contact-changed') return { success: false, error: CONTACT_CHANGED_ERROR }
    if (written.count === 0) {
      const exists = await db.customer.findUnique({ where: { id }, select: { gdprAnonymisedAt: true } })
      return { success: false, error: exists?.gdprAnonymisedAt ? ANONYMISED_CUSTOMER_REFUSAL : 'Customer not found' }
    }
    revalidatePath('/sales/contacts')
    revalidatePath('/sales')
    return { success: true }
  } catch (e) {
    await logActivity({ entityType: 'CUSTOMER', entityId: id, tag: 'sales', action: 'updated', level: 'ERROR', description: `Failed to update customer: ${String(e)}` })
    return { success: false, error: String(e) }
  }
}

export async function importContactsCsv(formData: FormData): Promise<CsvImportActionResult> {
  return withCsvCommentRowsNotice(formData, await importContactsCsvInner(formData))
}

async function importContactsCsvInner(formData: FormData): Promise<CsvImportActionResult> {
  const mode = getCsvImportMode(formData)
  const preview = isCsvImportDryRunMode(mode)
  await requirePermission('sales.create')
  try {
    const file = formData.get('file') as File
    if (!file) {
      return preview
        ? createCsvImportPreviewResult({ totalRows: 0, created: 0, updated: 0, errorCount: 1, errors: ['No file'], error: 'No file' })
        : createCsvImportExecutionResult({ created: 0, updated: 0, skipped: 0, errors: ['No file'], error: 'No file', success: false })
    }
    if (file.size > MAX_IMPORT_BYTES) {
      const error = `File exceeds maximum size (${MAX_IMPORT_BYTES / (1024 * 1024)} MB)`
      return preview
        ? createCsvImportPreviewResult({ totalRows: 0, created: 0, updated: 0, errorCount: 1, errors: [error], error })
        : createCsvImportExecutionResult({ created: 0, updated: 0, skipped: 0, errors: [error], error, success: false })
    }
    const text = await file.text()
    const damage = csvDiagnosticsErrors(parseCsvDiagnosed(text).diagnostics)
    if (damage.length > 0) {
      const error = `The file is not a well-formed CSV and nothing was imported. ${damage.join('; ')}`
      return preview
        ? createCsvImportPreviewResult({ totalRows: 0, created: 0, updated: 0, errorCount: damage.length, errors: damage, error })
        : createCsvImportExecutionResult({ created: 0, updated: 0, skipped: 0, errors: damage, error, success: false })
    }
    const parsed = parseCsvValidated(text)
    const rows = parsed.slice(0, MAX_IMPORT_ROWS)
    const dropped = parsed.length - rows.length
    const customers = await db.customer.findMany({
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        company: true,
        billingAddress: true,
        shippingAddress: true,
        gdprAnonymisedAt: true,
      },
    })
    const byId = new Map(customers.map((customer) => [customer.id, customer]))
    const byEmail = new Map<string, typeof customers>()
    const byIdentity = new Map<string, typeof customers>()
    for (const customer of customers) {
      // An anonymised contact carries placeholders, never matches a row by email or name, and is never updated.
      if (customer.gdprAnonymisedAt) continue
      if (customer.email) {
        const key = customer.email.trim().toLowerCase()
        byEmail.set(key, [...(byEmail.get(key) ?? []), customer])
      }
      const identityKey = [customer.firstName, customer.lastName, customer.company ?? '']
        .map((part) => part.trim().toLowerCase())
        .join('|')
      byIdentity.set(identityKey, [...(byIdentity.get(identityKey) ?? []), customer])
    }

    let created = 0
    let updated = 0
    let skipped = 0
    const errors: string[] = []
    if (dropped > 0) {
      errors.push(`File has more than ${MAX_IMPORT_ROWS} rows — ${dropped} row(s) skipped`)
    }

    for (let index = 0; index < rows.length; index++) {
      const r = rows[index]
      const lineNum = index + 2
      const customerId = r.customerId?.trim() || ''
      const firstName = (r.firstName || r.firstname || r['first name'] || '').trim()
      const lastName = (r.lastName || r.lastname || r['last name'] || '').trim()
      const email = (r.email || '').trim()
      const company = (r.company || '').trim()

      let existing = customerId ? (byId.get(customerId) ?? null) : null
      if (!existing && email) {
        const emailMatches = byEmail.get(email.toLowerCase()) ?? []
        if (emailMatches.length === 1) existing = emailMatches[0]
        else if (emailMatches.length > 1) {
          errors.push(`Row ${lineNum}: email "${email}" matches multiple contacts`)
          skipped++
          continue
        }
      }
      if (!existing) {
        const identityMatches = byIdentity.get([firstName, lastName, company].map((part) => part.toLowerCase()).join('|')) ?? []
        if (identityMatches.length === 1) existing = identityMatches[0]
        else if (identityMatches.length > 1) {
          errors.push(`Row ${lineNum}: contact name matches multiple records`)
          skipped++
          continue
        }
      }

      if (!firstName && !existing) {
        errors.push(`Row ${lineNum}: missing firstName or no existing contact match`)
        skipped++
        continue
      }

      try {
        if (existing && existing.gdprAnonymisedAt) {
          errors.push(`Row ${lineNum}: ${ANONYMISED_CUSTOMER_REFUSAL}`)
          skipped++
          continue
        }
        if (existing) {
          const billingAddress = mergeImportedAddress(r, 'billing', existing.billingAddress as AddressData | null)
          const shippingAddress = mergeImportedAddress(r, 'shipping', existing.shippingAddress as AddressData | null)
          // The same refusal as the contact dialog: the email of a record in an open person erasure (member, spared or held back) is not changed by an import. The check and the update
          // share one transaction (and, for a real email change, the CRM identity lock), so no erasure step runs between them.
          const data = {
            ...(firstName ? { firstName } : {}),
            ...(lastName ? { lastName } : {}),
            ...(email ? { email } : {}),
            ...(r.phone?.trim() ? { phone: r.phone.trim() } : {}),
            ...(company ? { company } : {}),
            ...(r.taxNumber?.trim() || r.taxnumber?.trim() || r['tax number']?.trim() ? { taxNumber: (r.taxNumber || r.taxnumber || r['tax number']).trim() } : {}),
            ...(billingAddress ? { billingAddress } : {}),
            ...(shippingAddress ? { shippingAddress } : {}),
            ...(r.notes?.trim() ? { notes: r.notes.trim() } : {}),
          }
          // A refused email change drops ONLY the email: the other details of the row (phone, name, address, notes) are still saved, and the row reports the refusal.
          const written = await db.$transaction(async (tx) => {
            const verdict = email ? await emailChangeRefusedByOpenErasure(tx, existing.id, email, { lock: !preview }) : false
            const refused = verdict !== false
            const { email: _email, ...rest } = data
            void _email
            const result = preview ? { count: 1 } : await tx.customer.updateMany({ where: { id: existing.id, gdprAnonymisedAt: null }, data: refused ? rest : data })
            return { count: result.count, refused, changed: verdict === 'changed' }
          }, { maxWait: 10_000, timeout: 30_000 })
          if (written.count === 0) {
            errors.push(`Row ${lineNum}: ${ANONYMISED_CUSTOMER_REFUSAL}`)
            skipped++
            continue
          }
          if (written.refused) errors.push(`Row ${lineNum}: ${written.changed ? CSV_CONTACT_CHANGED_NOTE : EMAIL_EDIT_REFUSED_ERROR} ${preview ? 'The other details of this row would be saved.' : 'The other details of this row were saved.'}`)
          updated++
        } else {
          if (!preview) {
            await db.customer.create({
              data: {
                firstName,
                lastName,
                email: email || null,
                phone: r.phone?.trim() || null,
                company: company || null,
                taxNumber: (r.taxNumber || r.taxnumber || r['tax number'] || '').trim() || null,
                billingAddress: mergeImportedAddress(r, 'billing', null) ?? Prisma.JsonNull,
                shippingAddress: mergeImportedAddress(r, 'shipping', null) ?? Prisma.JsonNull,
                notes: r.notes?.trim() || null,
              },
            })
          }
          created++
        }
      } catch (error) {
        errors.push(`Row ${lineNum}: ${String(error)}`)
        skipped++
      }
    }
    if (preview) {
      return createCsvImportPreviewResult({
        totalRows: parsed.length,
        created,
        updated,
        errorCount: skipped + dropped,
        errors,
      })
    }
    revalidatePath('/sales/contacts')
    await logActivity({
      entityType: 'IMPORT',
      tag: 'import',
      action: 'imported',
      level: errors.length && created === 0 && updated === 0 ? 'ERROR' : (errors.length ? 'WARNING' : 'INFO'),
      description: errors.length
        ? `Imported ${created} contacts, updated ${updated} from CSV with warnings: ${errors[0]}`
        : `Imported ${created} contacts, updated ${updated} from CSV`,
    })
    return createCsvImportExecutionResult({
      created,
      updated,
      skipped,
      errors,
      error: created === 0 && updated === 0 && errors.length > 0 ? errors[0] : undefined,
    })
  } catch (e) {
    const error = String(e)
    await runCsvImportMutation(mode, () => logActivity({ entityType: 'IMPORT', tag: 'import', action: 'imported', level: 'ERROR', description: `Failed to import contacts from CSV: ${error}` }))
    return preview
      ? createCsvImportPreviewResult({ totalRows: 0, created: 0, updated: 0, errorCount: 1, errors: [error], error })
      : createCsvImportExecutionResult({ created: 0, updated: 0, skipped: 0, errors: [error], error, success: false })
  }
}

/** `expectedMemberIds` is REQUIRED: the ids of the person's records the operator was shown. The server computes the cluster and refuses unless it is exactly that list. */
export async function anonymiseCustomer(customerId: string, expectedMemberIds: string[]): Promise<{ success: boolean; error?: string; warning?: string; openWarehouseOrders?: number; ambiguousWarehouseOrders?: number; erasedRecords?: number }> {
  const session = await requirePermission('sync')
  // ONE erasure path: when enabled, the storefront (WooCommerce) is asked to run its own erasure request for each record that has a storefront account or orders. The cluster
  // erasure calls the step with exactly the members it will erase, after its PENDING request exists and before the first is erased (lib/domain/erasure/storefront-erasure.ts).
  const storefront = createStorefrontErasureStep(session.user.id ?? null)
  // The erasure itself, and its name-free proof live in one place: see lib/domain/erasure. A customer merged with others is one person (owner decision
  // 2026-11-18): the erasure covers EVERY live record of the cluster, each by the same core, each with its own name-free record.
  const result = await eraseCustomerClusterPersonalData(customerId, { trigger: 'ON_REQUEST', userId: session.user.id ?? null, expectedMemberIds, beforeMembers: (ids, requestId, erasedSoFar, heldBack) => storefront.run(ids, requestId, erasedSoFar, heldBack), storefrontVerdictFor: (id) => storefront.verdictFor(id) })
  if (result.success) revalidatePath('/sales/contacts')
  // Records that share a mailbox with a record the operator SPARED were held back (neither erased nor sent to the storefront): say so, in the success AND the failure result.
  const heldNote = result.heldBackCustomerIds && result.heldBackCustomerIds.length > 0
    ? `${result.heldBackCustomerIds.length} other record${result.heldBackCustomerIds.length === 1 ? ' was' : 's were'} NOT erased and not sent to the storefront: ${result.heldBackCustomerIds.length === 1 ? 'it has' : 'they have'} the same mailbox as a record spared (excluded) from this erasure. Check ${result.heldBackCustomerIds.length === 1 ? 'it' : 'them'} by hand.`
    : null
  const heldIncompleteNote = result.heldBackIncomplete ? 'The list of held-back records may be INCOMPLETE: the person is too large to check in full, so records reachable only through a held-back record may not be listed or protected. Check the contacts that share this person\'s mailboxes by hand.' : null
  // Order email addresses that were NOT sent to the storefront (not provably this person's own): said in the success AND the failure result, as a number only.
  const skipped = storefront.summary.skippedAddresses
  const skippedNote = skipped > 0 ? `${skipped} other email address${skipped === 1 ? '' : 'es'} on this customer's orders ${skipped === 1 ? 'was' : 'were'} not sent to the storefront (${skipped === 1 ? 'it is' : 'they are'} not provably this person's own). Check ${skipped === 1 ? 'it' : 'them'} by hand in WP admin (Tools > Erase Personal Data).` : null
  const accounts = storefront.summary.skippedAccounts
  const accountsNote = accounts > 0 ? `${accounts} storefront account${accounts === 1 ? '' : 's'} on this customer's orders ${accounts === 1 ? 'was' : 'were'} not erased (${accounts === 1 ? 'it is' : 'they are'} not this customer's own account link). Check ${accounts === 1 ? 'it' : 'them'} by hand in WP admin (Users, and Tools > Erase Personal Data).` : null
  if (!result.success) return { success: false, error: [result.error, heldNote, heldIncompleteNote, skippedNote, accountsNote].filter(Boolean).join(' ') }
  // The operator is told AT THE TIME OF ERASURE what the erasure did not reach: warehouse orders still open hold the person's name and address, and IMS
  // does not write to the live warehouse. The sentence carries a number only.
  const open = result.warehouse.open
  const ambiguous = result.warehouse.ambiguous
  const sf = storefront.summary
  const storefrontNote = sf.mode === 'storefront'
    ? sf.retained.length > 0
      ? `Storefront erasure request${sf.requestIds.length === 1 ? '' : 's'} ${sf.requestIds.map((id) => `#${id}`).join(', ')} completed WITH ITEMS RETAINED: the storefront kept data (${sf.retained.join('; ')}), for example order data under WooCommerce's own retention setting. That data is still on the storefront and needs handling there.`
      : `Storefront erasure request${sf.requestIds.length === 1 ? '' : 's'} ${sf.requestIds.map((id) => `#${id}`).join(', ')} completed${sf.replayed > 0 ? ' (already done earlier)' : ''}.`
    : null
  if (open + ambiguous > 0) {
    return { success: true, erasedRecords: result.erasedCustomerIds.length, openWarehouseOrders: open, ambiguousWarehouseOrders: ambiguous, warning: [storefrontNote, heldNote, heldIncompleteNote, skippedNote, accountsNote, openWarehouseOrdersWarning(open, ambiguous)].filter(Boolean).join(' ') }
  }
  const note = [storefrontNote, heldNote, heldIncompleteNote, skippedNote, accountsNote].filter(Boolean).join(' ')
  return note ? { success: true, erasedRecords: result.erasedCustomerIds.length, warning: note } : { success: true, erasedRecords: result.erasedCustomerIds.length }
}
