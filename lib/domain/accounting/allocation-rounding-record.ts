/**
 * The activity record of an Allocated Inventory reversal too small to post: its `metadata.postedAmount` stays on Allocated Inventory, and the
 * closing sweep of a later removal counts it as rounding. It is evidence that sweep reads, not history, so activity-log retention keeps it
 * (lib/activity-log-cleanup.ts). In a module of its own so that both sides can name it without importing each other.
 */
export const ALLOCATION_ROUNDED_AWAY_ACTION = 'allocation_reversal_rounded_away'
