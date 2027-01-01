import { NotFoundView } from '@/components/error/not-found-view'
import { getSession } from '@/lib/auth/server'

/** Renders inside the app shell. The dashboard layout has already sent a signed-out visitor to /login. */
export default async function DashboardNotFound() {
  const session = await getSession()
  return <NotFoundView role={session?.user.role ?? null} />
}
