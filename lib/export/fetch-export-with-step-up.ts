import { isFreshAuthFailure } from '@/lib/auth/fresh-auth-result'

export type ExportDownload =
  | { status: 'ok'; blob: Blob; filename: string }
  /** The user closed the sign-in prompt: nothing to report. */
  | { status: 'cancelled' }
  | { status: 'error'; error: string }

/** Fetch an export, prompting once for a fresh sign-in when the server asks for it. */
export async function fetchExportWithStepUp(
  url: string,
  deps: { fetchImpl?: (url: string) => Promise<Response>; promptReauth: () => Promise<boolean> },
): Promise<ExportDownload> {
  const fetchImpl = deps.fetchImpl ?? ((target: string) => fetch(target))
  try {
    let response = await fetchImpl(url)
    if (response.status === 403) {
      const body = await response.clone().json().catch(() => null) as { code?: string } | null
      if (body && isFreshAuthFailure({ success: false, code: body.code })) {
        if (!(await deps.promptReauth())) return { status: 'cancelled' }
        response = await fetchImpl(url)
      }
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string } | null
      return { status: 'error', error: body?.error ?? `The export failed (${response.status}).` }
    }
    const filename = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'export.csv'
    return { status: 'ok', blob: await response.blob(), filename }
  } catch {
    return { status: 'error', error: 'The export failed. Check the connection and try again.' }
  }
}
