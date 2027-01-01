import type { Metadata } from 'next'
import { getCustomers } from '@/app/actions/customers'
import { ContactsClient } from './contacts-client'
import { normaliseContactsSearchParam } from './search-param'
import { readSavedColumns } from '@/lib/ui/saved-columns-server'
import { SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'

export const metadata: Metadata = { title: 'Customers' }

export default async function ContactsPage({ searchParams }: { searchParams: Promise<{ search?: string | string[] }> }) {
  const [customers, params] = await Promise.all([getCustomers(false), searchParams])
  const savedColumns = await readSavedColumns(SAVED_COLUMNS_KEYS.customers)
  const search = normaliseContactsSearchParam(params.search)
  // The key: arriving here again with another search (from the top bar) starts the list with it.
  return <ContactsClient key={search} initialCustomers={customers} initialSearch={search} savedColumns={savedColumns} />
}
