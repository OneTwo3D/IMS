import type { Prisma } from '@/app/generated/prisma/client'
import { PASSWORD_RESET_KEY_PREFIX } from '@/lib/auth/password-reset'

/**
 * Replace a user's password and remove every other way back into the account. All password paths (e-mailed reset,
 * admin reset, self-service change) go through here so they cannot drift apart.
 *
 *  - `sessionVersion` is bumped, which ends existing sessions.
 *  - Passkeys are removed: one added by someone else would otherwise survive the reset meant to evict them.
 *  - Open reset links are removed, so an older unused link cannot replace the new password.
 *  - With `scannerPin: 'clear'` (a reset by an administrator or by e-mailed link, not a change of one's own password)
 *    the scanner PIN and its wrong-try count are cleared and the user is signed out of any scanner, so the old PIN
 *    cannot be used again. Scanners paired by someone else stay paired; those the user paired end with `sessionVersion`.
 *
 * Run it inside a transaction so all of it commits or none of it does. `data` carries any other change to the same row.
 *
 * `scannerPinCleared` is true only when there was a PIN to clear.
 */
export async function resetUserCredentials(
  tx: Prisma.TransactionClient,
  input: { userId: string; passwordHash: string; scannerPin: 'clear' | 'keep'; data?: Prisma.UserUncheckedUpdateInput },
): Promise<{ scannerPinCleared: boolean }> {
  let scannerPinCleared = false
  if (input.scannerPin === 'clear') {
    // The filtered write answers "was there a PIN?" and locks the row, so a PIN sign-in running alongside is either
    // finished (and ended below) or sees the PIN gone.
    const { count } = await tx.user.updateMany({
      where: { id: input.userId, mobilePinHash: { not: null } },
      data: { mobilePinHash: null },
    })
    scannerPinCleared = count > 0
  }
  await tx.user.update({
    where: { id: input.userId },
    data: {
      ...input.data,
      passwordHash: input.passwordHash,
      sessionVersion: { increment: 1 },
      ...(input.scannerPin === 'clear' ? { mobilePinHash: null, mobilePinFailures: 0 } : {}),
    },
  })
  if (input.scannerPin === 'clear') {
    await tx.mobileDevice.updateMany({
      where: { operatorUserId: input.userId },
      data: { operatorUserId: null, operatorSessionVersion: null, operatorSeenAt: null },
    })
  }
  await tx.passkey.deleteMany({ where: { userId: input.userId } })
  await tx.oneTimeToken.deleteMany({ where: { key: { startsWith: PASSWORD_RESET_KEY_PREFIX }, value: input.userId } })
  return { scannerPinCleared }
}
