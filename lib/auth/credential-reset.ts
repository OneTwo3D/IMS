import type { Prisma } from '@/app/generated/prisma/client'
import { PASSWORD_RESET_KEY_PREFIX } from '@/lib/auth/password-reset'

/**
 * Replace a user's password and remove every other way back into the account. All password paths (e-mailed reset,
 * admin reset, self-service change) go through here so they cannot drift apart.
 *
 *  - `sessionVersion` is bumped, which ends existing sessions.
 *  - Passkeys are removed: one added by someone else would otherwise survive the reset meant to evict them.
 *  - Open reset links are removed, so an older unused link cannot replace the new password.
 *
 * Run it inside a transaction so all of it commits or none of it does. `data` carries any other change to the same row.
 */
export async function resetUserCredentials(
  tx: Prisma.TransactionClient,
  input: { userId: string; passwordHash: string; data?: Prisma.UserUncheckedUpdateInput },
): Promise<void> {
  await tx.user.update({
    where: { id: input.userId },
    data: { ...input.data, passwordHash: input.passwordHash, sessionVersion: { increment: 1 } },
  })
  await tx.passkey.deleteMany({ where: { userId: input.userId } })
  await tx.oneTimeToken.deleteMany({ where: { key: { startsWith: PASSWORD_RESET_KEY_PREFIX }, value: input.userId } })
}
