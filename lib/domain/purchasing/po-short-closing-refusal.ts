/** A closed-missing-units write that was refused, in words for the person. Thrown, so that nothing already written in the transaction stays. */
export class PoShortClosingRefusal extends Error {
  constructor(message: string, readonly status: 404 | 409 | 422 = 422) {
    super(message)
    this.name = 'PoShortClosingRefusal'
  }
}
