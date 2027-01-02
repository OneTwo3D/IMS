/** Layout classes of the sales order page that depend on the screen (docs/ui-guidelines.md section 5). */

/** Workflow buttons are at least 40 px high below 1024 px and on any touch screen. */
export const TOUCH = 'max-lg:h-10 pointer-coarse:h-10'

/** The same for a row action drawn as a text link. */
export const TOUCH_LINK = 'max-lg:min-h-10 max-lg:min-w-10 pointer-coarse:min-h-10 pointer-coarse:min-w-10'

/**
 * Line items below 1024 px: the table's rows become MobileRecordList cards (components/ui/mobile-records.tsx: the same
 * spacing, card and field look). ONE set of elements, restyled, so no figure or action exists twice on the page. A field's
 * label is its `data-label`, shown in place of the column header that is hidden there.
 */
export const LINE_CARDS = {
  table: 'max-lg:block lg:min-w-[700px]',
  header: 'max-lg:hidden',
  body: 'max-lg:block max-lg:space-y-3 max-lg:p-3',
  row: 'max-lg:flex max-lg:flex-wrap max-lg:items-stretch max-lg:gap-2 max-lg:rounded-lg max-lg:border! max-lg:border-border max-lg:bg-card max-lg:p-3 max-lg:shadow-sm',
  thumb: 'max-lg:w-auto max-lg:shrink-0 max-lg:p-0',
  product: 'max-lg:min-w-0 max-lg:flex-1 max-lg:basis-3/4 max-lg:p-0 max-lg:[overflow-wrap:anywhere]',
  field: 'max-lg:block max-lg:w-auto max-lg:min-w-28 max-lg:flex-1 max-lg:rounded-md max-lg:bg-muted/50 max-lg:px-2.5 max-lg:py-2 max-lg:text-left max-lg:text-sm max-lg:before:mb-1 max-lg:before:block max-lg:before:font-sans max-lg:before:text-[11px] max-lg:before:font-normal max-lg:before:uppercase max-lg:before:tracking-wide max-lg:before:text-muted-foreground max-lg:before:content-[attr(data-label)]',
  totals: 'max-lg:block max-lg:px-1 max-lg:py-2',
  totalRow: 'max-lg:flex max-lg:items-baseline max-lg:justify-between max-lg:gap-3',
  totalLabel: 'max-lg:min-w-0 max-lg:flex-1 max-lg:px-2 max-lg:text-left',
  totalValue: 'max-lg:px-2 max-lg:text-right',
} as const
