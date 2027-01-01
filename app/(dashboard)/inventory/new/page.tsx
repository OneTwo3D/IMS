import { redirect } from 'next/navigation'

export default function NewProductPage() {
  // The list opens the Add Product dialog.
  redirect('/inventory?create=1')
}
