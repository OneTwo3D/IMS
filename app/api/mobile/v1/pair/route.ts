import { getClientIp } from '@/lib/request-ip'
import { mobileErrorFrom, mobileGate, mobileJson, readMobileJson } from '@/lib/mobile/route'
import { limitPairAttempts, pairDevice } from '@/lib/mobile/pairing'

export const dynamic = 'force-dynamic'

/**
 * POST /api/mobile/v1/pair  { code, deviceName }  ->  201 { token, deviceId, deviceName, apiVersion }
 *
 * Public by design (the scanner has no credential yet); the one-time code is the credential. X-Api-Version is checked when
 * sent but not required here, so a first-run app that has not set its headers yet still gets a clear 401 for a bad code.
 */
export async function POST(req: Request): Promise<Response> {
  try {
    const refusal = await mobileGate(req, { versionHeaderRequired: false })
    if (refusal) return refusal
    const ip = getClientIp(req.headers)
    await limitPairAttempts(ip)
    const body = await readMobileJson(req, 2048)
    return mobileJson(await pairDevice({ code: body.code, deviceName: body.deviceName, ip }), 201)
  } catch (error) {
    return mobileErrorFrom(error)
  }
}
