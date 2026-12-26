import type { ReturnCaseActionResult } from '@/app/actions/return-cases'

/** How a card of the case page runs an action. `where` names the place its refusal is shown. */
export type CaseRun = (
  where: string,
  call: () => Promise<ReturnCaseActionResult>,
  done: string,
  after?: () => void,
  options?: {
    /** What to say when no answer came back. */
    lost?: string
    /** After a refusal: what was shown may be out of date. */
    refused?: () => void
  },
) => void
