import { latestScannerAppResponse } from '@/lib/mobile/app-download-response'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

/** The newest scanner app, so that the app can update itself. Answers any X-Api-Version: an outdated app needs it most. */
export const GET = mobileRoute({ anyApiVersion: true }, async (req) => {
  const response = await latestScannerAppResponse(req)
  if (response.status === 404) throw new MobileApiError(404, 'not_found', 'No scanner app has been uploaded to this server.')
  return response
})
