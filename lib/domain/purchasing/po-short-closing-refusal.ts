/** A closed-missing-units write that was refused, in words for the person. Thrown, so that nothing already written in the transaction stays. */
export class PoShortClosingRefusal extends Error {
  constructor(message: string, readonly status: 404 | 409 | 422 = 422) {
    super(message)
    this.name = 'PoShortClosingRefusal'
  }
}

/** A repeat of a request whose credit note has been discarded since: it is not success, and nothing is recorded again. */
export const DISCARDED_NOTE_REPEAT =
  'The credit note from this request has since been discarded, so this repeat saved nothing. Close this and reload the page, and enter a new one if it is still needed.'
