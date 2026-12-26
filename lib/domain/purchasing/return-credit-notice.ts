type ReturnCreditOutcome = {
  creditNote: unknown
  suppressedReturnCredit: number
  severalBills: boolean
  handEnteredCredit?: boolean
  earlierUnitsUnpaid?: boolean
}

/** What a hand-entered credit note on the order leaves for Finance to check: IMS cannot tell which units such a note is for. */
export function handEnteredCreditNotice(credit: ReturnCreditOutcome): string | null {
  if (!credit.handEnteredCredit) return null
  const parts = [
    credit.creditNote
      ? 'This order has a hand-entered credit note, so the draft supplier credit note covers only this return. IMS cannot tell which units a hand-entered note is for: ask Finance to check the two, and not to post the draft if the hand-entered note already covers these units.'
      : null,
    credit.earlierUnitsUnpaid
      ? 'Units returned earlier on this order may still need a supplier credit. Ask Finance to check the supplier credit notes.'
      : null,
  ].filter((part) => part !== null)
  return parts.length > 0 ? parts.join(' ') : null
}

/**
 * What the person who booked a return (or changed a replacement to a credit) is told when the draft supplier credit is
 * missing or short, or needs checking against a hand-entered note. It is shown to roles that see no amounts, so it names none.
 */
export function returnCreditNotice(credit: ReturnCreditOutcome): string | null {
  const parts = [missingDraftNotice(credit), handEnteredCreditNotice(credit)].filter((part) => part !== null)
  return parts.length > 0 ? parts.join(' ') : null
}

function missingDraftNotice(credit: ReturnCreditOutcome): string | null {
  if (credit.severalBills) {
    return 'No draft supplier credit note was created: this order is billed, over more than one bill, for units it no longer keeps. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
  }
  // Below one cent is rounding.
  if (credit.suppressedReturnCredit < 0.01) return null
  return credit.creditNote
    ? 'The draft supplier credit note is for less than is owed, because other credit notes already use part of the bill. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
    : 'No draft supplier credit note was created, because other credit notes already use the bill up. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
}
