/**
 * ONE QUESTION TO AN OFFICIAL NUMBER SERVICE (VIES, EOS): a POST to the one address, 4 seconds for the whole call with its body, an answer of at most
 * 64 KB, no redirect. The number is in the body and nowhere else, so no address or transport message can carry it. Nothing is logged here.
 */
import { startDeadline } from '@/lib/connectors/deadline'
import { connectorFetch } from '@/lib/security/connector-fetch'

export const CHECK_TIMEOUT_MS = 4000
const MAX_ANSWER_BYTES = 64 * 1024

/** `unavailable` is every answer that is no answer; `code` is one of a closed list and holds nothing the service said. */
export type NumberCheck = { state: 'valid' } | { state: 'invalid' } | { state: 'unavailable'; code: string }

/** A number as it is checked and sent, and as a reply's is compared: without spaces, dots and dashes, in upper case. */
export const tidyNumber = (number: string | null) => (number ?? '').replace(/[\s.\p{Pd}]/gu, '').toUpperCase()

export const unavailable = (code: string): NumberCheck => ({ state: 'unavailable', code })

/** Test seams. Absent = the real transport and the real limit. */
export type AskDeps = { fetchImpl?: typeof connectorFetch; timeoutMs?: number }

export async function askNumberService(
  url: string,
  request: { connectorName: 'VIES' | 'EOS'; headers: Record<string, string>; body: string },
  { fetchImpl = connectorFetch, timeoutMs = CHECK_TIMEOUT_MS }: AskDeps,
): Promise<{ ok: true; status: number; text: string } | { ok: false; code: 'timeout' | 'unreachable' }> {
  const { signal, within, late, stop } = startDeadline(timeoutMs)
  try {
    const res = await within(fetchImpl(url, { method: 'POST', headers: request.headers, body: request.body, signal }, {
      connectorName: request.connectorName,
      refuseRedirects: true,
      env: { ...process.env, CONNECTOR_FETCH_MAX_RESPONSE_BYTES: String(MAX_ANSWER_BYTES) },
    }))
    return { ok: true, status: res.status, text: await within(res.text()) }
  } catch {
    // What was thrown is not read.
    return { ok: false, code: late() ? 'timeout' : 'unreachable' }
  } finally {
    stop()
  }
}
