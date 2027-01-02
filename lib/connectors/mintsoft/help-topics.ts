/** Where the help links of the Mintsoft screens go. Browser-safe: it has only a type import. */
import type { HelpTarget } from '@/lib/help/help-topics'

export const MINTSOFT_HELP = {
  panel: { doc: 'warehouse', topic: 'Mintsoft' },
  suppliers: { doc: 'warehouse', anchor: 'purchase-orders-transfers-and-booking-in', topic: 'Mintsoft suppliers' },
} satisfies Record<string, HelpTarget>
