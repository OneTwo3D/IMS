import { PackageOpen } from 'lucide-react'

/**
 * Phone layout of the order lines table: each row becomes a card (the same table elements re-laid out with CSS, one DOM),
 * and every cell shows its column name above the value.
 */
export const PO_LINE_ROW_CLASS = 'max-sm:grid max-sm:grid-cols-3 max-sm:gap-x-3 max-sm:gap-y-2 max-sm:p-3'
export const PO_LINE_CELL_CLASS =
  'max-sm:block max-sm:p-0 max-sm:text-left max-sm:whitespace-normal max-sm:before:mb-0.5 max-sm:before:block max-sm:before:font-sans max-sm:before:text-[11px] max-sm:before:font-normal max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]'
export const PO_LINE_FOOT_CLASS =
  'max-sm:block max-sm:[&_tr]:flex max-sm:[&_tr]:justify-between max-sm:[&_tr]:gap-3 max-sm:[&_td]:block max-sm:[&_td:empty]:hidden'

/** What is still to come on a line, with how much of the ordered quantity has arrived. */
export function PoLineOutstanding({ ordered, arrived, outstanding, emphasise }: {
  ordered: number
  arrived: number
  outstanding: number
  /** The order can be received now, so what is still to come is what the reader is looking for. */
  emphasise: boolean
}) {
  const share = ordered > 0 ? Math.min(100, Math.max(0, (arrived / ordered) * 100)) : 0
  return (
    <div className="flex flex-col items-end gap-1 max-sm:items-start">
      {outstanding > 0 ? (
        <span className={emphasise ? 'inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-semibold text-warning-ink' : 'text-sm'}>
          {emphasise && <PackageOpen aria-hidden="true" className="h-3 w-3" />}
          {outstanding} due
        </span>
      ) : (
        <span className="text-muted-foreground">—</span>
      )}
      <div role="progressbar" aria-label={`${arrived} of ${ordered} received`} aria-valuemin={0} aria-valuemax={ordered} aria-valuenow={Math.min(arrived, ordered)} className="h-1.5 w-16 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: `${share}%` }} />
      </div>
    </div>
  )
}
