import { createInterface } from 'node:readline'

/**
 * One question on the terminal. The readline is closed right after the answer (so the terminal leaves raw mode and a later Ctrl-C is a real
 * SIGINT, not a keypress a lingering readline swallows). Ctrl-C or end-of-input while it waits REJECTS, so the caller's normal failure path runs
 * (for the Xero scripts: give the reservation back, exit non-zero). The caller must not call this when stdin is not a terminal.
 */
export function askOnce(question: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    let answered = false
    rl.on('SIGINT', () => { reject(new Error('Stopped before the first write: interrupted at the prompt.')); rl.close() })
    rl.on('close', () => { if (!answered) reject(new Error('Stopped before the first write: no answer was given (input closed).')) })
    rl.question(question, (a) => { answered = true; rl.close(); resolve(a) })
  })
}
