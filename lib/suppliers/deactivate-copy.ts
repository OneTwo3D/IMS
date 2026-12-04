/** Wording for the supplier deactivate confirmation: names the supplier and says what deactivation does. */
export function supplierDeactivateCopy(name: string) {
  return {
    title: `Deactivate ${name}?`,
    confirmLabel: 'Deactivate supplier',
    effects: [
      'It will no longer be offered when you create or edit a purchase order.',
      'Its existing purchase orders, receipts and history are kept and stay unchanged.',
      'The supplier is not deleted. You can reactivate it at any time from this page.',
    ],
  }
}
