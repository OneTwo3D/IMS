import { MobileApiError } from '@/lib/mobile/route'

/** Text that comes from the database layer or the runtime rather than from a business rule. */
const INTERNAL_FAILURE = /prisma|invocation|invalid `|transaction api|transaction already closed|deadlock detected|could not serialize|econn|timed? ?out|connection/i

/**
 * Turns a server action's `success: false` message into the scanner's answer: a business refusal is 422 `refused` with the
 * IMS's own text; a technical failure is thrown, so it becomes 500 `server_error` without its text and the scanner may retry.
 */
export function refusedByAction(message: string | undefined): Error {
  const text = (message ?? '').replace(/^Error: /, '')
  if (!text || INTERNAL_FAILURE.test(text)) return new Error('mobile action failed')
  return new MobileApiError(422, 'refused', text)
}
