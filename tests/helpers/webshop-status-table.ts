/**
 * BOTH STATUSES OF A PRODUCT in the webshop, as a table: the rows are the own status, the columns what the parent is (none: no parent).
 *   sell  sold, shown, publishable, drafted
 *   show  not sold; shown, publishable, drafted
 *   hide  not sold, not shown, not drafted; publishable by hand
 *   part  nothing: a Component
 * The effective status is `effectiveStatus(own, parent)` (lib/products/effective-status.ts): an own Archived is Archived under any parent.
 */
export const PARENTS = [null, 'DRAFT', 'ACTIVE', 'EOL', 'ARCHIVED', 'COMPONENT'] as const
export const TABLE = {
  //          none    DRAFT   ACTIVE  EOL     ARCHIVED COMPONENT
  DRAFT: ['show', 'show', 'show', 'show', 'hide', 'part'],
  ACTIVE: ['sell', 'show', 'sell', 'sell', 'hide', 'part'],
  EOL: ['sell', 'show', 'sell', 'sell', 'hide', 'part'],
  ARCHIVED: ['hide', 'hide', 'hide', 'hide', 'hide', 'hide'],
  COMPONENT: ['part', 'part', 'part', 'part', 'part', 'part'],
} as const
export type Cell = 'sell' | 'show' | 'hide' | 'part'
