import type { Metadata } from 'next'
import { getSupplierReturnList } from '@/app/actions/supplier-returns'
import { SupplierReturnsClient } from './supplier-returns-client'

export const metadata: Metadata = { title: 'Supplier Returns' }

export const dynamic = 'force-dynamic'

export default async function SupplierReturnsPage() {
  const list = await getSupplierReturnList()
  return <SupplierReturnsClient list={list} />
}
