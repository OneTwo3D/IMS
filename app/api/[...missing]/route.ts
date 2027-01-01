/**
 * Every unknown /api address answers 404 here. Without this route the app-shell catch-all page would take them,
 * and a caller with no session (a script, a scanner) would be redirected to /login instead of told "not found".
 */
function notFoundResponse(): Response {
  return Response.json({ error: 'Not found' }, { status: 404 })
}

export const GET = notFoundResponse
export const HEAD = notFoundResponse
export const POST = notFoundResponse
export const PUT = notFoundResponse
export const PATCH = notFoundResponse
export const DELETE = notFoundResponse
export const OPTIONS = notFoundResponse
