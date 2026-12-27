type ReturnCreditOutcome = {
  creditNote: unknown
  suppressedReturnCredit: number
  severalBills: boolean
  handEnteredCredit?: boolean
  earlierUnitsUnpaid?: boolean
  earlierCreditCounted?: boolean
  /** What has happened to the draft since it was made; absent while it is still a draft. Set when a report is written late. */
  draftSince?: 'posted' | 'deleted'
}

/**
 * What earlier credit notes leave for Finance to check: IMS cannot tell which units a hand-entered note is for, or a return credit
 * that records none.
 */
export function returnCreditCheckNotice(credit: ReturnCreditOutcome): string | null {
  const drafted = !credit.creditNote
    ? 'no draft was created for this return'
    : credit.draftSince === 'posted'
      ? 'the credit note drafted for this return, posted since, is for less than this return alone'
      : credit.draftSince === 'deleted'
        ? 'the draft made for this return, deleted since, was for less than this return alone'
        : 'the draft is for less than this return alone'
  const counted = credit.earlierCreditCounted
    ? `An earlier return credit on this bill does not say which units it covers, so its amount was taken into account and ${drafted}. Ask Finance to check the supplier credit notes${credit.handEnteredCredit ? '' : ' before anything is raised by hand: that credit may already pay for these units'}.`
    : null
  if (!credit.handEnteredCredit) return counted
  const parts = [
    credit.creditNote && credit.draftSince === 'posted'
      ? 'This order has a hand-entered credit note, and the credit note drafted for this return has been posted since. IMS cannot tell which units a hand-entered note is for: ask Finance to check that the two do not credit the same units.'
      : credit.creditNote && credit.draftSince === 'deleted'
        ? 'This order has a hand-entered credit note, and the draft made for this return has been deleted since. IMS cannot tell which units a hand-entered note is for: ask Finance to check whether it covers these units before anything is raised by hand.'
      : credit.creditNote
      ? 'This order has a hand-entered credit note, so the draft supplier credit note covers only this return. IMS cannot tell which units a hand-entered note is for: ask Finance to check the two. If the hand-entered credit note covers these units and is still a draft, discard it and post the return draft. Only if the hand-entered credit note is already posted, leave the return draft unposted.'
      : null,
    counted,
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
  const parts = [missingDraftNotice(credit), returnCreditCheckNotice(credit)].filter((part) => part !== null)
  return parts.length > 0 ? parts.join(' ') : null
}

function missingDraftNotice(credit: ReturnCreditOutcome): string | null {
  if (credit.severalBills) {
    return 'No draft supplier credit note was created: this order is billed, over more than one bill, for units it no longer keeps. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
  }
  // Below one cent is rounding.
  if (credit.suppressedReturnCredit < 0.01) return null
  if (credit.creditNote && credit.draftSince) {
    return `The supplier credit note drafted for this return was for less than is owed, because other credit notes already use part of the bill, and it has been ${credit.draftSince} since. Ask Finance to check the supplier credit notes: part of what is owed may still be missing.`
  }
  return credit.creditNote
    ? 'The draft supplier credit note is for less than is owed, because other credit notes already use part of the bill. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
    : 'No draft supplier credit note was created, because other credit notes already use the bill up. Ask Finance to check the supplier credit notes and to raise by hand only what is missing.'
}
