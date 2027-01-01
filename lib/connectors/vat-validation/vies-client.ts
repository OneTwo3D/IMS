/**
 * THE CALL TO VIES, the EU's VAT number check (`POST check-vat-number`, the EU's published swagger contract of VIES on-the-Web). It changes nothing
 * there. Read are `valid`, `userError`, the error codes and `countryCode`: the name and address VIES answers with are neither read nor kept, and
 * neither is its `vatNumber`, which VIES may have corrected before checking it. The number stored and returned is the one asked.
 *
 * Only VIES's own explicit no is a no (`valid: false`, or its `INVALID_INPUT`). Every other fault and every reply that cannot be read is
 * `unavailable`. The fault names are those of the VIES WSDL.
 */
import { askNumberService, unavailable, type AskDeps, type NumberCheck } from './ask'
import { tidyNumber } from './tidy-number'

export const VIES_CHECK_URL = 'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number'

/** A fault of one member state is not one of VIES: its code is one the caller does not count against the whole service. */
const FAULT_CODES: Readonly<Record<string, string>> = {
  MS_UNAVAILABLE: 'vies_ms_unavailable',
  MS_MAX_CONCURRENT_REQ: 'vies_ms_busy',
  MS_MAX_CONCURRENT_REQ_TIME: 'vies_ms_busy',
  TIMEOUT: 'vies_ms_timeout',
  SERVICE_UNAVAILABLE: 'vies_service_unavailable',
  GLOBAL_MAX_CONCURRENT_REQ: 'vies_global_busy',
  GLOBAL_MAX_CONCURRENT_REQ_TIME: 'vies_global_busy',
  IP_BLOCKED: 'vies_ip_blocked',
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The fault the reply names, or null. `userError` carries `VALID` or `INVALID` where there is none. */
function faultOf(body: Record<string, unknown>): string | null {
  const wrapper = Array.isArray(body.errorWrappers) ? body.errorWrappers[0] : undefined
  if (isObject(wrapper) && typeof wrapper.error === 'string') return wrapper.error
  if (body.actionSucceed === false) return ''
  const { userError } = body
  return typeof userError === 'string' && userError !== '' && userError !== 'VALID' && userError !== 'INVALID' ? userError : null
}

/** Whether the reply says it is about another country than was asked; `GR` is `EL`. Where it names none, it says nothing. */
const namesAnotherCountry = (named: unknown, asked: string) =>
  named !== undefined && named !== null && named !== '' && tidyNumber(String(named)).replace(/^GR$/, 'EL') !== asked

export async function checkViesVatNumber(number: { countryCode: string; vatNumber: string }, deps: AskDeps = {}): Promise<NumberCheck> {
  const reply = await askNumberService(VIES_CHECK_URL, {
    connectorName: 'VIES',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ countryCode: number.countryCode, vatNumber: number.vatNumber }),
  }, deps)
  // VIES waits on the member state, so our own limit is mostly one slow country: a code of its own, which is not counted against VIES.
  if (!reply.ok) return unavailable(reply.code === 'timeout' ? 'vies_timeout' : reply.code)
  const failedStatus = reply.status === 200 ? null : unavailable(`http_${reply.status}`)
  let body: unknown
  try {
    body = JSON.parse(reply.text)
  } catch {
    body = null
  }
  if (!isObject(body)) return failedStatus ?? unavailable('unreadable')
  const fault = faultOf(body)
  if (fault !== null && fault !== 'INVALID_INPUT') return unavailable(FAULT_CODES[fault] ?? 'vies_fault')
  if (fault === null && failedStatus) return failedStatus
  if (namesAnotherCountry(body.countryCode, number.countryCode)) return unavailable('unreadable')
  // A yes removes VAT, so it has to agree with itself. After the faults above, which keep their own codes.
  if (body.valid === true && (fault === 'INVALID_INPUT' || ![undefined, null, '', 'VALID'].includes(body.userError as string))) return unavailable('unreadable')
  if (fault === 'INVALID_INPUT') return { state: 'invalid' }
  if (typeof body.valid !== 'boolean') return unavailable('unreadable')
  return { state: body.valid ? 'valid' : 'invalid' }
}
