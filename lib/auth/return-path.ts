/**
 * Where a user goes after signing in: the page they asked for, when it is safe to follow and their role may open
 * it, and the dashboard otherwise. Browser-safe (the login and two-factor forms import it).
 */
import { hasPermission, type Permission } from '@/lib/permissions'

const DEFAULT_DESTINATION = '/dashboard'
const MAX_LENGTH = 2048
/** First segments that are never a return target: API addresses, the sign-in pages themselves and framework files. */
const NEVER_RETURN_TO = new Set(['api', 'login', '2fa', 'forgot-password', 'reset-password', '_next'])

/**
 * `raw` unchanged when it is a same-origin relative path (with its query), otherwise null. Anything a browser could
 * read as another origin is refused, including percent-encoded forms of it.
 */
export function safeReturnPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_LENGTH) return null
  // A leading slash, then printable ASCII only (a real address is percent-encoded) and no backslash anywhere.
  if (!/^\/[\x21-\x7e]*$/.test(raw) || raw.includes('\\')) return null

  // The path part is decoded until it stops changing, so that no layer of encoding hides anything.
  let path = raw.split(/[?#]/, 1)[0]
  for (let round = 0; ; round += 1) {
    let decoded: string
    try {
      decoded = decodeURIComponent(path)
    } catch {
      return null
    }
    if (decoded === path) break
    if (round === 3) return null
    path = decoded
  }

  if (path.startsWith('//') || path.includes('\\') || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(path)) return null
  const segments = path.split('/')
  // "." and ".." are resolved by the browser and could turn the path into "//host".
  if (segments.some((segment) => segment === '.' || segment === '..')) return null
  if (NEVER_RETURN_TO.has(segments[1].toLowerCase())) return null
  return raw
}

/** The permissions (any one of them) behind each top-level section of the app, as the sidebar offers them. */
export const SECTION_PERMISSIONS: Record<string, readonly Permission[]> = {
  activity: ['activity_log'],
  analytics: ['analytics', 'analytics.inventory_ledger'],
  dashboard: ['dashboard'],
  inventory: ['inventory'],
  manufacturing: ['manufacturing'],
  onboarding: ['settings'],
  'purchase-orders': ['purchasing'],
  sales: ['sales'],
  settings: ['settings'],
  'stock-control': ['stock_control', 'returns.write_off'],
  sync: ['sync'],
  trade: ['internal'],
}

/**
 * Whether a signed-in role should be sent back to `path`. This only chooses a landing page; every page and action
 * still authorises for itself. A supplier goes to nothing but its own portal, help and profile.
 */
export function mayRoleOpenPath(path: string, role: string): boolean {
  const section = path.split(/[?#]/, 1)[0].split('/')[1] ?? ''
  if (section === '' || section === 'help' || section === 'profile') return true
  if (role === 'SUPPLIER') return section === 'supplier'
  if (section === 'supplier') return false
  const required = Object.hasOwn(SECTION_PERMISSIONS, section) ? SECTION_PERMISSIONS[section] : null
  return required ? required.some((permission) => hasPermission(role, permission)) : hasPermission(role, 'internal')
}

export function destinationAfterLogin(raw: unknown, role: string | null | undefined): string {
  const path = safeReturnPath(raw)
  return path && role && mayRoleOpenPath(path, role) ? path : DEFAULT_DESTINATION
}
