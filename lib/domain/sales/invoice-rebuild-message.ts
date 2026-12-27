/** What staff are told after "Build again" (app/(dashboard)/sync/build-invoice-again-control.tsx). Pure, so that it can be tested without the page. */
export async function buildAgainMessage(build: () => Promise<{ success: boolean; invoiceNumber?: string | null; error?: string }>): Promise<string> {
  try {
    const result = await build()
    return result.success ? `Invoice ${result.invoiceNumber ?? ''} was built again and is queued to be sent.` : result.error ?? 'The invoice was not built again.'
  } catch {
    // A lost answer leaves open whether the change went through, so the sentence claims neither.
    return 'IMS could not confirm that the invoice was built again. Reload the page and look at the row.'
  }
}
