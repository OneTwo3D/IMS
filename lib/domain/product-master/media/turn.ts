/**
 * ONE PICTURE IS PREPARED AT A TIME in this process: preparing holds the whole picture unpacked in memory, several times over. The others wait their turn, but not for ever.
 */
let taken = false
const waiting: (() => void)[] = []

/** Runs `work` when its turn comes. `{ ok: false }`, with nothing run, where that takes longer than `waitMs`. */
export async function withTurn<T>(waitMs: number, work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  if (taken) {
    const got = await new Promise<boolean>((resolve) => {
      const enter = () => { clearTimeout(timer); resolve(true) }
      const timer = setTimeout(() => { waiting.splice(waiting.indexOf(enter), 1); resolve(false) }, waitMs)
      waiting.push(enter)
    })
    if (!got) return { ok: false }
  }
  taken = true
  try {
    return { ok: true, value: await work() }
  } finally {
    const next = waiting.shift()
    if (next) next()
    else taken = false
  }
}
