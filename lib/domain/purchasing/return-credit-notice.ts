/**
 * What the person who booked a return (or changed a replacement to a credit) is told when the draft supplier credit is
 * missing or short. It is shown to roles that see no amounts, so it names none.
 */
export function returnCreditNotice(credit: { creditNote: unknown; suppressedReturnCredit: number; severalBills: boolean }): string | null {
  if (credit.severalBills) {
    return 'No draft supplier credit note was created: this order is billed, over more than one bill, for units it no longer keeps. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
  }
  // Below one cent is rounding.
  if (credit.suppressedReturnCredit < 0.01) return null
  return credit.creditNote
    ? 'The draft supplier credit note is for less than is owed, because other credit notes already use part of the bill. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
    : 'No draft supplier credit note was created, because other credit notes already use the bill up. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
}
