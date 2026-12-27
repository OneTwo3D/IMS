/**
 * RETURN CASES: open, approve (split into cancel and return), reject, withdraw, and set the amounts without an item.
 *
 * Nothing here writes stock, reservations, refunds, order status or accounting rows: only the return case tables.
 * Every change takes the order lock first, then reads again, and ends in `restageReturnCase` (stage.ts). There are no
 * server actions yet: whoever calls these has already checked the permission (open, approve, reject: `sales.process`).
 */
import { createHash } from 'node:crypto'

import { Prisma, type ReturnCaseAmountKind, type ReturnCaseKind, type ReturnCaseRoute, type ReturnCaseSource, type ReturnCaseWindowState } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { coverRows } from '@/lib/domain/returns/case-cover'
import { computeAvailability, isKitLine, isRefundedInFull, partSentHint, readCaseClaims, readOrderLineUnits, type LineAvailability, type LineUnits, type UnitClaim } from '@/lib/domain/returns/availability'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { QUOTE_REFUSAL, canHaveReturnCase } from '@/lib/domain/returns/order-eligibility'
import { restageReturnCase, type DerivedStage } from '@/lib/domain/returns/stage'
import { assertCasesWithinOrderMoney } from '@/lib/domain/returns/outside-refunds'
import { autoConfirmStoppedInTx } from '@/lib/domain/returns/return-stop'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { shopOrderNumber } from '@/lib/domain/sales/scanned-return-order'

type Client = Pick<typeof db, '$transaction'>
type Tx = Prisma.TransactionClient

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const
const WITHDRAWAL_REFUND_DAYS = 14

export type ReturnCaseLineInput = {
  salesOrderLineId: string
  /** Line units, or units of the component when `componentProductId` is given. */
  qty: DecimalInput
  reasonId?: string | null
  /** A single part of a kit coming back. Support only. */
  componentProductId?: string | null
  /** Stop these units, or take them back, when the request says which. */
  requestedRoute?: ReturnCaseRoute | null
}

export type ReturnCaseAmountInput = {
  kind: ReturnCaseAmountKind
  /** FEE only: the order's fee line. */
  salesOrderLineId?: string | null
  /** Order currency, excluding VAT. */
  agreedNet: DecimalInput
  note?: string | null
}

export type OpenReturnCaseInput = {
  orderId: string
  kind: ReturnCaseKind
  /** The retry key: the same key with the same content gives the same case back. */
  idempotencyKey: string
  /** The shop's own id of the request (the withdrawal plugin). */
  externalRequestKey?: string | null
  lines?: readonly ReturnCaseLineInput[]
  amounts?: readonly ReturnCaseAmountInput[]
  customerNote?: string | null
  staffNote?: string | null
  /** When the request arrived, if earlier than now. */
  receivedAt?: Date | null
  /** Withdrawals only. */
  windowState?: ReturnCaseWindowState | null
  actorId?: string | null
}

export type OpenReturnCaseResult = { id: string; number: string; receivedAt: Date; replayed: boolean }

const KINDS: ReadonlySet<string> = new Set(['RETURN', 'WITHDRAWAL', 'REFUND_ONLY', 'UNKNOWN'])
const SOURCES: ReadonlySet<string> = new Set(['SUPPORT', 'WEBSHOP', 'SHOP_WITHDRAWAL', 'SHOP_CANCEL', 'SCANNER', 'SHOP_REFUND'])
const WINDOW_STATES: ReadonlySet<string> = new Set(['OPEN', 'CLOSED', 'UNKNOWN'])
const AMOUNT_KINDS: ReadonlySet<string> = new Set(['SHIPPING', 'FEE', 'GOODWILL'])
const ROUTES: ReadonlySet<string> = new Set(['CANCEL', 'RETURN'])

function parseRoute(value: ReturnCaseRoute | null | undefined, componentProductId: string | null): ReturnCaseRoute | null {
  if (!value) return null
  if (!ROUTES.has(value)) return invalid('unknown route')
  if (componentProductId && value === 'CANCEL') return invalid('a single part of a kit can only come back')
  return value
}

/** What a person calls an order line. */
const lineName = (line: Pick<LineUnits, 'sku' | 'description'>): string => line.sku || line.description

const invalid = (message: string): never => {
  throw new ReturnCaseError('invalid_input', message)
}

/** A figure that fits a Decimal(_, 4) column, above zero (or zero where allowed). */
function parseFigure(value: DecimalInput, label: string, options: { zero?: boolean; whole?: boolean } = {}): Decimal {
  let figure: Decimal
  try {
    figure = toDecimal(value)
  } catch {
    return invalid(`${label} is not a number`)
  }
  if (value === null || value === undefined || value === '' || !figure.isFinite() || figure.decimalPlaces() > 4) return invalid(`${label} is not a number with at most 4 decimals`)
  if (figure.lt(0) || (!options.zero && figure.isZero()) || figure.gte(100_000_000)) return invalid(`${label} is out of range`)
  if (options.whole && !figure.isInteger()) return invalid(`${label} must be a whole number of units`)
  return figure
}

const text = (value: string | null | undefined): string | null => (value?.trim() ? value.trim() : null)

type NormalisedLine = { salesOrderLineId: string; componentProductId: string | null; qty: Decimal; reasonId: string | null; requestedRoute: ReturnCaseRoute | null }
type NormalisedAmount = { kind: ReturnCaseAmountKind; salesOrderLineId: string | null; agreedNet: Decimal; note: string | null }

function normaliseLines(lines: readonly ReturnCaseLineInput[]): NormalisedLine[] {
  const seen = new Set<string>()
  return lines.map((line) => {
    if (!line.salesOrderLineId) return invalid('a line names no order line')
    const componentProductId = line.componentProductId || null
    const key = JSON.stringify([line.salesOrderLineId, componentProductId])
    if (seen.has(key)) return invalid(`order line ${line.salesOrderLineId} is named twice`)
    seen.add(key)
    return {
      salesOrderLineId: line.salesOrderLineId,
      componentProductId,
      qty: parseFigure(line.qty, 'a quantity', { whole: true }),
      reasonId: line.reasonId || null,
      requestedRoute: parseRoute(line.requestedRoute, componentProductId),
    }
  }).sort((a, b) => a.salesOrderLineId.localeCompare(b.salesOrderLineId) || (a.componentProductId ?? '').localeCompare(b.componentProductId ?? ''))
}

function normaliseAmounts(amounts: readonly ReturnCaseAmountInput[]): NormalisedAmount[] {
  return amounts.map((amount) => {
    if (!AMOUNT_KINDS.has(amount.kind)) return invalid('unknown kind of amount')
    const salesOrderLineId = amount.salesOrderLineId || null
    // Goodwill may name the item it is for, or none.
    if ((amount.kind === 'FEE' && salesOrderLineId === null) || (amount.kind === 'SHIPPING' && salesOrderLineId !== null)) return invalid('a fee names its order line; shipping names none')
    return { kind: amount.kind, salesOrderLineId, agreedNet: parseFigure(amount.agreedNet, 'an amount'), note: text(amount.note) }
  }).sort((a, b) => a.kind.localeCompare(b.kind) || (a.salesOrderLineId ?? '').localeCompare(b.salesOrderLineId ?? '') || a.agreedNet.cmp(b.agreedNet) || (a.note ?? '').localeCompare(b.note ?? ''))
}

type NormalisedOpen = {
  input: OpenReturnCaseInput
  source: ReturnCaseSource
  lines: NormalisedLine[]
  amounts: NormalisedAmount[]
  customerNote: string | null
  staffNote: string | null
  externalRequestKey: string | null
  windowState: ReturnCaseWindowState | null
  fingerprint: string
}

function normaliseOpen(input: OpenReturnCaseInput, source: ReturnCaseSource): NormalisedOpen {
  if (!input.orderId) invalid('no order')
  if (!text(input.idempotencyKey)) invalid('no retry key')
  if (!KINDS.has(input.kind)) invalid('unknown kind of case')
  if (!SOURCES.has(source)) invalid('unknown source')
  const lines = normaliseLines(input.lines ?? [])
  const amounts = normaliseAmounts(input.amounts ?? [])
  if (lines.length === 0 && amounts.length === 0) invalid('a case needs at least one item or amount')
  if (input.kind === 'REFUND_ONLY' && lines.length > 0) invalid('a refund-only case names amounts, not items')
  if (input.windowState && (input.kind !== 'WITHDRAWAL' || !WINDOW_STATES.has(input.windowState))) invalid('a window state belongs to a withdrawal')
  if (input.receivedAt && !Number.isFinite(input.receivedAt.getTime())) invalid('the time received is not a time')
  const customerNote = text(input.customerNote)
  const staffNote = text(input.staffNote)
  const externalRequestKey = text(input.externalRequestKey)
  const windowState = input.kind === 'WITHDRAWAL' ? input.windowState ?? 'UNKNOWN' : null
  // What the caller asked for, and nothing the clock or the database adds (a retry may stamp another time received).
  const fingerprint = createHash('sha256').update(JSON.stringify({
    orderId: input.orderId,
    kind: input.kind,
    source,
    externalRequestKey,
    lines: lines.map((line) => [line.salesOrderLineId, line.componentProductId, line.qty.toFixed(), line.reasonId, line.requestedRoute]),
    amounts: amounts.map((amount) => [amount.kind, amount.salesOrderLineId, amount.agreedNet.toFixed(), amount.note]),
    customerNote,
    staffNote,
    windowState,
  })).digest('hex')
  return { input, source, lines, amounts, customerNote, staffNote, externalRequestKey, windowState, fingerprint }
}

/**
 * Check the items of a new case, line by line, each line counting the ones before it. A withdrawal is a right the customer
 * exercises: it is recorded whatever is available, and approval is where it can be refused.
 */
function claimLines(units: ReadonlyMap<string, LineUnits>, held: readonly UnitClaim[], lines: readonly NormalisedLine[], source: ReturnCaseSource, kind: ReturnCaseKind): void {
  const claims = [...held]
  for (const line of lines) {
    const orderLine = units.get(line.salesOrderLineId)
    if (!orderLine) throw new ReturnCaseError('invalid_input', `order line ${line.salesOrderLineId} is not on this order`)
    if (line.componentProductId) {
      if (source !== 'SUPPORT') invalid('only support can return a single part of a kit')
      if (!isKitLine(orderLine) || !orderLine.requirements.some((requirement) => requirement.productId === line.componentProductId)) {
        invalid(`order line ${line.salesOrderLineId} has no such part`)
      }
    }
    if (kind !== 'WITHDRAWAL') checkAvailable(orderLine, computeAvailability(orderLine, claims), line)
    claims.push({ salesOrderLineId: line.salesOrderLineId, componentProductId: line.componentProductId, route: line.requestedRoute, qty: line.qty })
  }
}

function assertReadable(orderLine: LineUnits): void {
  if (orderLine.unreadable) {
    throw new ReturnCaseError('shipped_unreadable', `What has shipped of ${lineName(orderLine)} cannot be counted: a shipment carries goods the line is not made of.`)
  }
}

function checkAvailable(orderLine: LineUnits, free: LineAvailability, line: NormalisedLine): void {
  assertReadable(orderLine)
  const refuse = (limit: Decimal, what: string) => {
    if (line.qty.gt(limit)) throw new ReturnCaseError('not_available', `only ${limit.toFixed()} ${what} of ${lineName(orderLine)}${line.componentProductId || line.requestedRoute === 'CANCEL' ? '' : partSentHint(orderLine)}`)
  }
  if (line.componentProductId) refuse(free.component(line.componentProductId), 'of that part can be returned')
  else if (line.requestedRoute === 'CANCEL') refuse(free.unshipped, 'units not yet shipped can be cancelled')
  else if (line.requestedRoute === 'RETURN') refuse(free.shipped, 'shipped units can be returned')
  else refuse(free.unshipped.add(free.shipped), 'units can be returned or cancelled')
}

async function checkAmountLines(tx: Tx, orderId: string, amounts: readonly NormalisedAmount[]): Promise<void> {
  const named = (kind: ReturnCaseAmountKind) => amounts.flatMap((amount) => (amount.kind === kind && amount.salesOrderLineId ? [amount.salesOrderLineId] : []))
  const onItems = new Set(named('GOODWILL'))
  if (onItems.size > 0 && await tx.salesOrderLine.count({ where: { id: { in: [...onItems] }, orderId } }) !== onItems.size) invalid('goodwill on an item must name a line of this order')
  const ids = named('FEE')
  if (ids.length === 0) return
  const fees = await tx.salesOrderLine.count({ where: { id: { in: ids }, orderId, OR: [{ externalFeeItemId: { not: null } }, { wclcFeeKind: { not: null } }] } })
  if (fees !== new Set(ids).size) invalid('a fee amount must name a fee line of this order')
}

/** `RMA` + shop order number, then `-2`, `-3`, ... */
async function nextCaseNumber(tx: Tx, order: { id: string; orderNumber: string | null; externalOrderNumber: string | null }): Promise<string> {
  const base = `RMA${shopOrderNumber(order)}`
  const taken = new Set((await tx.returnCase.findMany({
    where: { OR: [{ number: base }, { number: { startsWith: `${base}-` } }] },
    select: { number: true },
  })).map((row) => row.number))
  let number = base
  for (let n = 2; taken.has(number); n++) number = `${base}-${n}`
  return number
}

/** What identifies a request apart from the typed texts, in one stable order. */
const structureOf = (lines: ReadonlyArray<{ salesOrderLineId: string; componentProductId: string | null; qty: string; reasonId: string | null; route: string | null }>, amounts: ReadonlyArray<{ kind: string; salesOrderLineId: string | null; agreedNet: string }>): string =>
  JSON.stringify([
    lines.map((line) => JSON.stringify([line.salesOrderLineId, line.componentProductId, line.qty, line.reasonId, line.route])).sort(),
    amounts.map((amount) => JSON.stringify([amount.kind, amount.salesOrderLineId, amount.agreedNet])).sort(),
  ])

/**
 * Is this the request that opened the case? Asked when the fingerprint is gone (an erased order keeps no hash of typed
 * text): everything but the texts is compared with what the opening recorded on the timeline.
 */
async function matchesOpening(tx: Tx, caseId: string, orderId: string, request: NormalisedOpen): Promise<boolean> {
  const found = await tx.returnCase.findUniqueOrThrow({
    where: { id: caseId },
    select: { orderId: true, kind: true, source: true, windowState: true, externalRequestKey: true, events: { where: { code: 'opened' }, select: { data: true } } },
  })
  const opened = found.events[0]?.data as { lines?: Parameters<typeof structureOf>[0]; amounts?: Parameters<typeof structureOf>[1] } | null | undefined
  if (!opened) return false
  return found.orderId === orderId && found.kind === request.input.kind && found.source === request.source
    && found.windowState === request.windowState && found.externalRequestKey === request.externalRequestKey
    && structureOf(opened.lines ?? [], opened.amounts ?? []) === structureOf(request.lines.map(openedLine), request.amounts.map(amountData))
}

const openedLine = (line: NormalisedLine) => ({ salesOrderLineId: line.salesOrderLineId, componentProductId: line.componentProductId, qty: line.qty.toFixed(), reasonId: line.reasonId, route: line.requestedRoute })

/**
 * The same opening inside a caller's transaction (a later one-step "cancel with refund"). The caller must retry the whole
 * transaction on a unique violation; `openReturnCase` does.
 */
export async function openReturnCaseInTx(tx: Tx, input: OpenReturnCaseInput, source: ReturnCaseSource, now: Date): Promise<OpenReturnCaseResult> {
  const request = normaliseOpen(input, source)
  await lockSalesOrder(tx, input.orderId)
  const order = await tx.salesOrder.findUnique({
    where: { id: input.orderId },
    select: { id: true, orderNumber: true, externalOrderNumber: true, erasedAt: true, isQuote: true },
  })
  if (!order) throw new ReturnCaseError('order_not_found', 'order not found')

  const key = input.idempotencyKey.trim()
  const select = { id: true, number: true, receivedAt: true, requestFingerprint: true } as const
  const replay = (found: { id: string; number: string; receivedAt: Date }) => ({ id: found.id, number: found.number, receivedAt: found.receivedAt, replayed: true })
  const sameKey = await tx.returnCase.findUnique({ where: { idempotencyKey: key }, select })
  if (sameKey) {
    const same = sameKey.requestFingerprint === '' ? await matchesOpening(tx, sameKey.id, order.id, request) : sameKey.requestFingerprint === request.fingerprint
    if (!same) throw new ReturnCaseError('idempotency_conflict', 'this retry key was used for a different request')
    return replay(sameKey)
  }
  if (request.externalRequestKey) {
    const sameRequest = await tx.returnCase.findUnique({ where: { externalRequestKey: request.externalRequestKey }, select })
    if (sameRequest) {
      const same = sameRequest.requestFingerprint === '' ? await matchesOpening(tx, sameRequest.id, order.id, request) : sameRequest.requestFingerprint === request.fingerprint
      if (!same) throw new ReturnCaseError('external_request_conflict', 'this shop request is already a case with other content')
      return replay(sameRequest)
    }
  }
  if (!(await readReturnCasesEnabled(tx))) throw new ReturnCaseError('switched_off', 'return cases are switched off')
  if (!canHaveReturnCase(order)) throw new ReturnCaseError('quote_order', QUOTE_REFUSAL)

  const reasonIds = [...new Set(request.lines.flatMap((line) => (line.reasonId ? [line.reasonId] : [])))]
  // Locked until commit, so a reason cannot be deleted between this check and the lines that point at it.
  if (reasonIds.length > 0) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM return_reasons WHERE id IN (${Prisma.join(reasonIds)}) FOR KEY SHARE`
    if (locked.length !== reasonIds.length) invalid('unknown return reason')
  }
  // A customer's own request is recorded whatever is left (approval decides), as are goods and shop messages that happened.
  const asked = input.kind !== 'WITHDRAWAL' && (source === 'SUPPORT' || source === 'WEBSHOP' || source === 'SHOP_CANCEL')
  if (asked && await isRefundedInFull(tx, order.id)) {
    throw new ReturnCaseError('not_available', 'This order has already been refunded in full: nothing is left to claim on it.')
  }
  if (request.lines.length > 0) {
    claimLines(await readOrderLineUnits(tx, order.id), await readCaseClaims(tx, order.id), request.lines, source, input.kind)
  }
  await checkAmountLines(tx, order.id, request.amounts)

  const receivedAt = input.receivedAt ?? now
  // An erased customer's order takes no new text.
  const keep = (value: string | null) => (order.erasedAt ? null : value)
  const number = await nextCaseNumber(tx, order)
  const created = await tx.returnCase.create({
    data: {
      number,
      orderId: order.id,
      kind: input.kind,
      source,
      receivedAt,
      windowState: request.windowState,
      refundDueAt: input.kind === 'WITHDRAWAL' ? new Date(receivedAt.getTime() + WITHDRAWAL_REFUND_DAYS * 24 * 60 * 60 * 1000) : null,
      customerNote: keep(request.customerNote),
      staffNote: keep(request.staffNote),
      idempotencyKey: key,
      // The hash covers typed notes: none is kept for an erased customer.
      requestFingerprint: order.erasedAt ? '' : request.fingerprint,
      externalRequestKey: request.externalRequestKey,
      // Taken with the order lock held: cases of one order are ordered as they were written, not as the callers started.
      createdAt: new Date(),
      lines: {
        create: request.lines.map((line) => ({
          salesOrderLineId: line.salesOrderLineId,
          componentProductId: line.componentProductId,
          reasonId: line.reasonId,
          requestedQty: line.qty,
          requestedRoute: line.requestedRoute,
        })),
      },
      amounts: {
        create: request.amounts.map((amount) => ({ kind: amount.kind, salesOrderLineId: amount.salesOrderLineId, agreedNet: amount.agreedNet, note: keep(amount.note) })),
      },
    },
    select: { id: true },
  })
  if (asked) await assertCasesWithinOrderMoney(tx, order.id, created.id)
  await restageReturnCase(tx, created.id, {
    code: 'opened',
    now,
    actorId: input.actorId,
    source,
    data: {
      lines: request.lines.map(openedLine),
      amounts: request.amounts.map(amountData),
    },
  }, { opening: true })
  return { id: created.id, number, receivedAt, replayed: false }
}

const amountData = (amount: NormalisedAmount) => ({ kind: amount.kind, salesOrderLineId: amount.salesOrderLineId, agreedNet: amount.agreedNet.toFixed() })

const isUniqueViolation = (error: unknown): boolean => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'

export async function openReturnCase(input: OpenReturnCaseInput, source: ReturnCaseSource, now: Date, client: Client = db): Promise<OpenReturnCaseResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.$transaction((tx) => openReturnCaseInTx(tx, input, source, now), TX_OPTIONS)
    } catch (error) {
      // Two orders that share a shop order number (case number), or one retry key used on two orders at once: the next
      // attempt reads what the other wrote.
      if (!isUniqueViolation(error) || attempt >= 5) throw error
    }
  }
}

/** Lock the case's order, then read the case. */
async function lockCase(tx: Tx, caseId: string) {
  const found = await tx.returnCase.findUnique({ where: { id: caseId }, select: { orderId: true } })
  if (!found) throw new ReturnCaseError('case_not_found', 'return case not found')
  await lockSalesOrder(tx, found.orderId)
  return tx.returnCase.findUniqueOrThrow({
    where: { id: caseId },
    include: {
      lines: { orderBy: [{ salesOrderLineId: 'asc' }, { componentProductId: { sort: 'asc', nulls: 'first' } }] },
      amounts: true,
      order: { select: { erasedAt: true } },
      refunds: { where: { deletedAt: null }, select: { id: true } },
    },
  })
}

type LockedCase = Awaited<ReturnType<typeof lockCase>>

const isDecidedOrEnded = (found: LockedCase) => found.decidedAt !== null || found.rejectedAt !== null || found.withdrawnAt !== null

async function replaceAmounts(tx: Tx, found: LockedCase, amounts: NormalisedAmount[]): Promise<void> {
  await checkAmountLines(tx, found.orderId, amounts)
  await tx.returnCaseAmount.deleteMany({ where: { caseId: found.id } })
  await tx.returnCaseAmount.createMany({
    data: amounts.map((amount) => ({
      caseId: found.id,
      kind: amount.kind,
      salesOrderLineId: amount.salesOrderLineId,
      agreedNet: amount.agreedNet,
      note: found.order.erasedAt ? null : amount.note,
    })),
  })
}

export type ApproveReturnCaseInput = {
  /** Lines not named are approved as requested. */
  lines?: ReadonlyArray<{ caseLineId: string; approvedQty?: DecimalInput; route?: ReturnCaseRoute | null; cancelQty?: DecimalInput | null; payBeforeGoods?: boolean; agreedNet?: DecimalInput | null }>
  /** Given: replaces the amounts without an item. */
  amounts?: readonly ReturnCaseAmountInput[]
  actorId: string | null
}

/**
 * Approve a case. The route of an item is the one staff give (`route: null` sets aside what the request asked), else the one
 * the request gave, `cancelQty` splits a line into that many "do not send" and the rest "comes back", and each is limited by what is free
 * on it NOW. Without either it is derived where there is no choice: only one route is possible, or every free unit is taken
 * (those not shipped are cancelled, the rest returned). Otherwise approval asks (`route_needed`) rather than guess. Lines
 * that never ship have only CANCEL.
 */
export async function approveReturnCase(caseId: string, input: ApproveReturnCaseInput, now: Date, client: Client = db): Promise<DerivedStage> {
  return client.$transaction((tx) => approveReturnCaseInTx(tx, caseId, input, now), TX_OPTIONS)
}

export async function approveReturnCaseInTx(tx: Tx, caseId: string, input: ApproveReturnCaseInput, now: Date): Promise<DerivedStage> {
  const found = await lockCase(tx, caseId)
  if (isDecidedOrEnded(found)) throw new ReturnCaseError('already_decided', 'this case is already decided')
  const changes = new Map((input.lines ?? []).map((line) => [line.caseLineId, line]))
  for (const id of changes.keys()) if (!found.lines.some((line) => line.id === id)) invalid(`case line ${id} is not on this case`)

  const units = found.lines.length > 0 ? await readOrderLineUnits(tx, found.orderId) : new Map<string, LineUnits>()
  const claims = await readCaseClaims(tx, found.orderId, found)
  const decisions: Array<{ salesOrderLineId: string; componentProductId: string | null; route: string | null; qty: string }> = []
  let approvedUnits = toDecimal(0)
  let anyReturn = false
  // For the money check below: whether this approval states money of its own, or takes units that are not already here.
  let statedMoney = false
  let unbookedUnits = false
  // Goods already booked in (a case where they came before the decision) can only be approved as coming back.
  const booked = new Set((await tx.returnCaseReceipt.findMany({ where: { reversedAt: null, caseLine: { caseId: found.id } }, select: { caseLineId: true } })).map((receipt) => receipt.caseLineId))

  for (const line of found.lines) {
    const change = changes.get(line.id)
    const requested = toDecimal(line.requestedQty)
    // A withdrawal may ask for more than the line has: unnamed, it is approved up to the line.
    const ordered = units.get(line.salesOrderLineId)?.ordered
    const asked = line.componentProductId === null && ordered !== undefined && requested.gt(ordered) ? ordered : requested
    const approved = change?.approvedQty === undefined ? asked : parseFigure(change.approvedQty, 'an approved quantity', { zero: true, whole: true })
    if (approved.gt(requested)) invalid(`more is approved than was asked for on case line ${line.id}`)
    const agreed = change?.agreedNet === undefined || change.agreedNet === null ? null : parseFigure(change.agreedNet, 'an agreed amount', { zero: true })
    const payBeforeGoods = change?.payBeforeGoods === true
    if (line.componentProductId && approved.gt(0) && agreed === null) invalid('say the amount to pay for the single part, without VAT (0 if nothing is paid for it)')
    approvedUnits = approvedUnits.add(approved)
    if (booked.has(line.id)) {
      const arrived = toDecimal(line.receivedQty).add(line.scrappedQty)
      const floor = arrived.lt(requested) ? arrived : requested
      if (approved.isZero() || approved.lt(floor) || change?.route === 'CANCEL') {
        throw new ReturnCaseError('goods_booked', `goods are already booked in on case line ${line.id}: approve at least what arrived, as a return`)
      }
    }
    if (approved.isZero()) {
      await tx.returnCaseLine.update({ where: { id: line.id }, data: { approvedQty: approved, route: null, agreedNet: agreed } })
      decisions.push({ salesOrderLineId: line.salesOrderLineId, componentProductId: line.componentProductId, route: null, qty: '0' })
      continue
    }
    if (agreed?.gt(0)) statedMoney = true
    if (!booked.has(line.id)) unbookedUnits = true
    const orderLine = units.get(line.salesOrderLineId)
    if (!orderLine) invalid(`order line ${line.salesOrderLineId} is no longer on this order`)
    assertReadable(orderLine!)
    // Goods already booked in are here, whatever the despatch records show.
    const free = computeAvailability(booked.has(line.id) ? { ...orderLine!, shippedWhole: undefined } : orderLine!, claims)
    const split = change?.cancelQty === undefined || change.cancelQty === null || line.componentProductId ? null : parseFigure(change.cancelQty, 'the quantity not to send', { zero: true, whole: true })
    if (split?.gt(approved)) invalid(`more is not to be sent than is approved on case line ${line.id}`)
    // Goods already booked in came back, whatever is typed here (refused above when "do not send" was chosen).
    if (split?.gt(0) && booked.has(line.id)) throw new ReturnCaseError('goods_booked', `goods are already booked in on case line ${line.id}: approve them as a return`)
    const chosen = change?.route === undefined ? line.requestedRoute : change.route
    const wanted = booked.has(line.id) && !line.componentProductId ? 'RETURN' : split ? null : parseRoute(chosen, line.componentProductId)
    const limit = (available: Decimal) => {
      if (approved.lte(available)) return
      const name = lineName(orderLine!)
      // One case line is either not sent or sent back. When both are possible for some units, say how many of each.
      const message = wanted && !line.componentProductId && free.unshipped.gt(0) && free.shipped.gt(0)
        ? `${name}: only ${free.unshipped.toFixed()} unit(s) can be "do not send" and ${free.shipped.toFixed()} "comes back". Say how many of each, or approve fewer.`
        : `${name} no longer has that many units available${wanted ? ` to ${wanted === 'CANCEL' ? 'not send' : 'come back'}` : ''}`
      throw new ReturnCaseError('not_available', `${message}${wanted === 'CANCEL' ? '' : partSentHint(orderLine!)}`)
    }
    let cancel = toDecimal(0)
    if (line.componentProductId) limit(free.component(line.componentProductId))
    else if (split) {
      if (split.gt(free.unshipped) || approved.sub(split).gt(free.shipped)) {
        throw new ReturnCaseError('not_available', `${lineName(orderLine!)}: only ${free.unshipped.toFixed()} unit(s) can be "do not send" and ${free.shipped.toFixed()} "comes back".`)
      }
      cancel = split
    } else if (wanted === 'CANCEL') {
      limit(free.unshipped)
      cancel = approved
    } else if (wanted === 'RETURN') limit(free.shipped)
    else {
      const all = free.unshipped.add(free.shipped)
      limit(all)
      if (free.unshipped.gt(0) && free.shipped.gt(0) && approved.lt(all)) {
        throw new ReturnCaseError('route_needed', `Say for ${lineName(orderLine!)} whether the units are not to be sent or come back: some have shipped and some have not.`)
      }
      cancel = approved.lt(free.unshipped) ? approved : free.unshipped
    }
    const back = approved.sub(cancel)
    const claim = (route: 'CANCEL' | 'RETURN', qty: Decimal) => {
      claims.push({ salesOrderLineId: line.salesOrderLineId, componentProductId: line.componentProductId, route, qty })
      decisions.push({ salesOrderLineId: line.salesOrderLineId, componentProductId: line.componentProductId, route, qty: qty.toFixed() })
    }
    if (cancel.gt(0) && back.gt(0)) {
      // Two lines; the agreed amount is divided by quantity, the rounding rest with the returned units.
      const cancelAgreed = agreed === null ? null : agreed.mul(cancel).div(approved).toDecimalPlaces(4)
      await tx.returnCaseLine.update({ where: { id: line.id }, data: { route: 'CANCEL', requestedQty: cancel, approvedQty: cancel, agreedNet: cancelAgreed } })
      await tx.returnCaseLine.create({
        data: {
          caseId: found.id,
          salesOrderLineId: line.salesOrderLineId,
          reasonId: line.reasonId,
          requestedQty: requested.sub(cancel),
          requestedRoute: line.requestedRoute,
          route: 'RETURN',
          approvedQty: back,
          payBeforeGoods,
          agreedNet: agreed === null ? null : agreed.sub(cancelAgreed!),
        },
      })
      claim('CANCEL', cancel)
      claim('RETURN', back)
    } else {
      const route = back.gt(0) ? 'RETURN' : 'CANCEL'
      await tx.returnCaseLine.update({ where: { id: line.id }, data: { route, approvedQty: approved, payBeforeGoods: route === 'RETURN' && payBeforeGoods, agreedNet: agreed } })
      claim(route, approved)
    }
    if (back.gt(0)) anyReturn = true
  }

  const amounts = input.amounts === undefined ? null : normaliseAmounts(input.amounts)
  if (amounts) await replaceAmounts(tx, found, amounts)
  if (approvedUnits.isZero() && (amounts ?? found.amounts).length === 0) throw new ReturnCaseError('nothing_approved', 'nothing is approved: reject the case instead')

  await tx.returnCase.update({ where: { id: found.id }, data: { decidedAt: now, decidedById: input.actorId, rmaIssuedAt: anyReturn ? now : null } })
  // Goods already booked in are approved by their units whatever is left, as they are here. Money stated beside them or on
  // them, and units not booked in, are held to what the order has left.
  if (booked.size === 0 || unbookedUnits || statedMoney || (amounts ?? found.amounts).length > 0) await assertCasesWithinOrderMoney(tx, found.orderId, found.id)
  // Units of an order that was never sent to a warehouse need nobody's confirmation.
  await autoConfirmStoppedInTx(tx, found.orderId, found.id)
  return restageReturnCase(tx, found.id, {
    code: 'approved',
    now,
    actorId: input.actorId,
    data: { lines: decisions, ...(amounts ? { amounts: amounts.map(amountData) } : {}) },
  })
}

/** `staffReason` is added to the staff note (never shown to the customer); `customerReason` is written FOR the customer. */
export async function rejectReturnCase(caseId: string, input: { actorId: string | null; customerReason?: string | null; staffReason?: string | null }, now: Date, client: Client = db): Promise<DerivedStage> {
  return client.$transaction(async (tx) => {
    const found = await lockCase(tx, caseId)
    if (isDecidedOrEnded(found)) throw new ReturnCaseError('already_decided', 'this case is already decided')
    if (await tx.returnCaseReceipt.count({ where: { reversedAt: null, caseLine: { caseId } } }) > 0) {
      throw new ReturnCaseError('goods_booked', 'goods are already booked in on this case: it cannot be rejected')
    }
    await tx.returnCaseLine.updateMany({ where: { caseId }, data: { approvedQty: 0 } })
    await tx.returnCase.update({
      where: { id: caseId },
      data: {
        decidedAt: now, decidedById: input.actorId, rejectedAt: now, customerReason: found.order.erasedAt ? null : text(input.customerReason),
        ...(text(input.staffReason) && !found.order.erasedAt ? { staffNote: [found.staffNote, `Rejected: ${text(input.staffReason)}`].filter(Boolean).join('\n') } : {}),
      },
    })
    return restageReturnCase(tx, caseId, { code: 'rejected', now, actorId: input.actorId })
  }, TX_OPTIONS)
}

/** True when the order is refunded in full, another case's refund is part of that, and units this case does not want sent are in no refund. */
async function countedAsNotSentElsewhere(tx: Tx, found: LockedCase): Promise<boolean> {
  const cancels = found.lines.filter((line) => line.route === 'CANCEL' && line.componentProductId === null && toDecimal(line.approvedQty ?? 0).gt(0))
  if (cancels.length === 0) return false
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: found.orderId },
    select: { refundStatus: true, refunds: { where: { deletedAt: null }, select: { returnCaseId: true, returnCaseCover: true, lines: { select: { returnCaseLineId: true, qty: true } } } } },
  })
  if (order.refundStatus !== 'FULL' || !order.refunds.some((refund) => refund.returnCaseId !== null && refund.returnCaseId !== found.id)) return false
  const refunded = [...order.refunds.flatMap((refund) => refund.lines), ...coverRows(order.refunds)]
  return cancels.some((line) => toDecimal(line.approvedQty ?? 0).gt(
    refunded.filter((row) => row.returnCaseLineId === line.id).reduce((sum, row) => sum.add(toDecimal(row.qty)), toDecimal(0))))
}

/** The customer takes the request back. Only while nothing has happened: no goods booked or written off, no refund. */
export async function withdrawReturnCase(caseId: string, input: { actorId: string | null }, now: Date, client: Client = db): Promise<DerivedStage> {
  return client.$transaction(async (tx) => {
    const found = await lockCase(tx, caseId)
    const moved = found.lines.some((line) => !toDecimal(line.receivedQty).isZero() || !toDecimal(line.scrappedQty).isZero() || !toDecimal(line.notArrivedQty).isZero())
    // A part of a kit booked in does not move the line's figures until the kit is whole: the receipts tell.
    const receipts = await tx.returnCaseReceipt.count({ where: { reversedAt: null, caseLine: { caseId } } })
    if (found.rejectedAt || found.withdrawnAt || found.replacementOrderId || found.refunds.length > 0 || moved || receipts > 0) {
      throw new ReturnCaseError('not_withdrawable', 'this case can no longer be withdrawn')
    }
    // Another case's refund may have counted these units as not to be sent and given the whole order's money back.
    if (await countedAsNotSentElsewhere(tx, found)) {
      throw new ReturnCaseError('not_withdrawable', 'this order has been refunded in full, so the units of this case are not to be sent: it cannot be withdrawn')
    }
    await tx.returnCase.update({ where: { id: caseId }, data: { withdrawnAt: now } })
    return restageReturnCase(tx, caseId, { code: 'withdrawn_by_customer', now, actorId: input.actorId })
  }, TX_OPTIONS)
}

/** Replace the money without an item (shipping, fees, goodwill) while the case is open and has no refund. */
export async function setReturnCaseAmounts(
  caseId: string,
  /** `mayChangeApproved` false: the caller may change the amounts of a case that is not approved, and no other. */
  input: { amounts: readonly ReturnCaseAmountInput[]; actorId: string | null; mayChangeApproved?: boolean },
  now: Date,
  client: Client = db,
): Promise<DerivedStage> {
  const amounts = normaliseAmounts(input.amounts)
  return client.$transaction(async (tx) => {
    const found = await lockCase(tx, caseId)
    if (found.stage === 'CLOSED' || found.refunds.length > 0) throw new ReturnCaseError('amounts_closed', 'the amounts of this case can no longer be changed')
    if (input.mayChangeApproved === false && found.decidedAt !== null) throw new ReturnCaseError('amounts_closed', 'this case is approved: changing its amounts needs the right to make refunds')
    const hasItems = found.lines.some((line) => !toDecimal(found.decidedAt ? line.approvedQty ?? 0 : line.requestedQty).isZero())
    if (amounts.length === 0 && !hasItems) invalid('a case needs at least one item or amount')
    await replaceAmounts(tx, found, amounts)
    if (amounts.length > 0) await assertCasesWithinOrderMoney(tx, found.orderId, caseId)
    return restageReturnCase(tx, caseId, { code: 'amounts_changed', now, actorId: input.actorId, data: { amounts: amounts.map(amountData) } })
  }, TX_OPTIONS)
}

/** Replace the staff note. An erased customer's order takes no new text. */
export async function setReturnCaseStaffNote(caseId: string, input: { note: string | null }, client: Client = db): Promise<void> {
  await client.$transaction(async (tx) => {
    const found = await lockCase(tx, caseId)
    if (found.order.erasedAt) throw new ReturnCaseError('invalid_input', 'the customer of this order was erased: no new note can be written')
    await tx.returnCase.update({ where: { id: caseId }, data: { staffNote: text(input.note) } })
  }, TX_OPTIONS)
}
