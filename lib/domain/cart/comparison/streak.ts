/**
 * FAULTS IN A ROW of a comparison run, so that an outage stops it after few orders and a few faulty orders do not stop it for good. Pure.
 */

/** A failed read of the shop, a provider that did not answer, or a thrown error (a failed save too). */
export type FaultKind = 'shop' | 'provider' | 'errors'
/** `skipped`: skipped or outside the regions. `neutral`: an order left for its own state, which says nothing of a fault of ours or theirs. */
export type OrderEvent = FaultKind | 'compared' | 'skipped' | 'neutral'
/** 'probe': ask one order from the far end of the batch next. A kind: stop, the last fault being of it. */
export type StreakAnswer = 'go' | 'probe' | FaultKind

const FAULTS_IN_A_ROW = 3
const PROBES_PER_RUN = 3

export function faultStreak(): { after: (event: OrderEvent, moreInBatch: boolean) => StreakAnswer } {
  let faults = 0
  let shopOnly = true
  let last: FaultKind = 'errors'
  let probes = 0
  let probing = false
  const end = () => {
    faults = 0
    shopOnly = true
  }
  return {
    after: (event, moreInBatch) => {
      const probed = probing
      probing = false
      if (event === 'compared') end()
      // A skip shows that the shop answered, and nothing about a provider or our own side.
      else if (event === 'skipped') {
        if (shopOnly) end()
      } else if (event !== 'neutral') {
        faults++
        shopOnly &&= event === 'shop'
        last = event
        if (probed) return last
      }
      // Only a probe that did not end the streak counts: a few orders that always fail, spread over a queue of good ones, never stop a run.
      if (probed && faults > 0) probes++
      if (faults < FAULTS_IN_A_ROW) return 'go'
      // A probe that neither ended the streak nor added to it answered nothing: another is asked while there is one.
      if (probes >= PROBES_PER_RUN || !moreInBatch) return last
      probing = true
      return 'probe'
    },
  }
}
