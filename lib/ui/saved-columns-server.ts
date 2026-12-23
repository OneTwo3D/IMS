import { cookies } from 'next/headers'
import { savedColumnsCookieName, type SavedColumnsKey } from './saved-columns'

/** The column choice this browser sent with the request, for the server render. Null when it has not saved one. */
export async function readSavedColumns(key: SavedColumnsKey): Promise<string | null> {
  return (await cookies()).get(savedColumnsCookieName(key))?.value ?? null
}
