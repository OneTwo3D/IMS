import type { Metadata } from 'next'
import { getCustomers } from '@/app/actions/customers'
import { ContactsClient } from './contacts-client'
import { normaliseContactsSearchParam } from './search-param'

export const metadata: Metadata = { title: 'Customers' }

export default async function ContactsPage({ searchParams }: { searchParams: Promise<{ search?: string | string[] }> }) {
  const [customers, params] = await Promise.all([getCustomers(false), searchParams])
  return <ContactsClient initialCustomers={customers} initialSearch={normaliseContactsSearchParam(params.search)} />
}
