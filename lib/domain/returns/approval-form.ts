/**
 * WHAT THE APPROVAL FORM SHOWS AND SENDS for each line, from what approval can still choose (approval.ts) and what was
 * typed. Import-free apart from types, so the case page can use it.
 *
 * The route is always sent when only one is possible: left out, approval would fall back to what was first asked, which may
 * no longer be possible (units asked to be stopped have shipped since).
 */
import type { ApprovalOption } from '@/lib/domain/returns/approval'

export type ApprovalRoute = 'CANCEL' | 'RETURN'

export const ROUTE_TEXT: Readonly<Record<ApprovalRoute, string>> = { CANCEL: 'Do not send', RETURN: 'Comes back' }

export type ApprovalItem = { caseLineId: string; description: string; asked: number; wanted: ApprovalRoute | null; isPart?: boolean }

/** `SPLIT`: some units are not sent and the rest come back. */
export type ApprovalChoice = ApprovalRoute | 'SPLIT' | ''

export type ApprovalTyped = Readonly<Record<string, { qty?: string; route?: ApprovalChoice; cancelQty?: string; agreed?: string } | undefined>>

export type ApprovalFormLine<T extends ApprovalItem = ApprovalItem> = {
  item: T
  max: number
  maxCancel: number
  maxReturn: number
  /** Both routes are possible: a person picks. */
  choice: boolean
  /** What is selected, or the only route possible; '' when nothing is. */
  route: ApprovalChoice
  qty: string
  /** Of `qty`, how many are not to be sent: used with `SPLIT`. */
  cancelQty: string
  /** For a single part of a kit: the amount to pay for it, without VAT. */
  agreed: string
  /** Set when what was asked for is no longer possible. */
  note: string | null
}

export function approvalFormLines<T extends ApprovalItem>(items: readonly T[], options: readonly ApprovalOption[], typed: ApprovalTyped): ApprovalFormLine<T>[] {
  return items.map((item) => {
    const option = options.find((entry) => entry.caseLineId === item.caseLineId)
    const max = option?.max ?? 0
    const maxCancel = option?.maxCancel ?? 0
    const maxReturn = option?.maxReturn ?? 0
    const choice = maxCancel > 0 && maxReturn > 0
    const sole: ApprovalRoute | '' = maxCancel > 0 ? 'CANCEL' : maxReturn > 0 ? 'RETURN' : ''
    const route = choice ? typed[item.caseLineId]?.route ?? item.wanted ?? '' : sole
    const note = !choice && sole && item.wanted && item.wanted !== sole
      ? sole === 'RETURN'
        ? 'Asked for: do not send. That is no longer possible, only a return is: approving means the units come back.'
        : 'Asked for: comes back. That is not possible, only "do not send" is: approving means the units are not sent.'
      : null
    return { item, max, maxCancel, maxReturn, choice, route, note, qty: typed[item.caseLineId]?.qty ?? String(Math.min(item.asked, max)), cancelQty: typed[item.caseLineId]?.cancelQty ?? '', agreed: typed[item.caseLineId]?.agreed ?? '' }
  })
}

export type ApprovalPayload =
  | { ok: true; lines: Array<{ caseLineId: string; approvedQty: string; route: ApprovalRoute | null; cancelQty?: string; agreedNet?: string }> }
  | { ok: false; error: string }

export function approvalPayload(lines: readonly ApprovalFormLine[]): ApprovalPayload {
  for (const line of lines) {
    const qty = Number(line.qty)
    if (line.item.isPart && qty > 0 && !line.agreed.trim()) return { ok: false, error: `${line.item.description}: say the amount to pay for the single part, without VAT (0 if nothing is paid for it).` }
    if (!line.choice || !(qty > 0)) continue
    if (!line.route) return { ok: false, error: `${line.item.description}: say whether the units are not to be sent or come back.` }
    if (line.route === 'SPLIT') {
      const cancel = Number(line.cancelQty)
      if (!line.cancelQty.trim() || !Number.isInteger(cancel) || cancel < 0 || cancel > qty) return { ok: false, error: `${line.item.description}: say how many of the ${qty} are not to be sent.` }
      if (cancel > line.maxCancel || qty - cancel > line.maxReturn) return { ok: false, error: `${line.item.description}: only ${line.maxCancel} can be "do not send" and ${line.maxReturn} "comes back".` }
      continue
    }
    const most = line.route === 'CANCEL' ? line.maxCancel : line.maxReturn
    if (qty > most) return { ok: false, error: `${line.item.description}: only ${most} can be "${ROUTE_TEXT[line.route].toLowerCase()}". Approve up to that number here and open a second case for the rest.` }
  }
  return {
    ok: true,
    lines: lines.map((line) => ({
      caseLineId: line.item.caseLineId,
      approvedQty: line.qty.trim() || '0',
      ...(line.item.isPart && line.agreed.trim() ? { agreedNet: line.agreed.trim() } : {}),
      ...(line.route === 'SPLIT' ? { route: null, cancelQty: line.cancelQty.trim() || '0' } : { route: line.route || null }),
    })),
  }
}
