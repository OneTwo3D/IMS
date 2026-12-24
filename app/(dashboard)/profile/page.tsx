import type { Metadata } from 'next'
import { getProfileData } from '@/app/actions/profile'
import { isOwnMobilePinLocked } from '@/app/actions/mobile-devices'
import { ProfileForm } from '@/components/profile/profile-form'
import { TotpSetup } from '@/components/auth/totp-setup'
import { ScannerPinForm } from '@/components/profile/scanner-pin'
import { hasPermission } from '@/lib/permissions'

export const metadata: Metadata = { title: 'Profile' }

export default async function ProfilePage() {
  const user = await getProfileData()
  if (!user) return null
  const hasScannerPin = hasPermission(user.role, 'internal')
  const pinLocked = hasScannerPin && await isOwnMobilePinLocked()

  return (
    <div className="max-w-2xl space-y-6">
      {/* Sticky header keeps the title and Save action visible while scrolling. On a small screen the title scrolls
          away and only the Save row stays (`contents`, so that the row can stick for the whole page). */}
      <div className="sticky top-0 z-10 -mx-3 sm:-mx-4 md:-mx-6 flex items-start justify-between gap-3 border-b bg-background/95 px-3 sm:px-4 md:px-6 py-3 backdrop-blur compact:contents">
        <div className="compact:mb-3">
          <h1 className="text-2xl font-semibold">Profile</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Manage your account, security, and profile picture.
          </p>
        </div>
        {/* Save (portaled here from ProfileForm) sits top-right, matching the product page */}
        <div
          id="profile-actions"
          className="flex items-center gap-3 compact:sticky compact:-top-3 compact:sm:-top-4 compact:md:-top-6 compact:z-10 compact:-mx-3 compact:sm:-mx-4 compact:md:-mx-6 compact:mb-6 compact:justify-end compact:border-b compact:bg-background compact:px-3 compact:sm:px-4 compact:md:px-6 compact:py-2"
        />
      </div>

      <ProfileForm user={user} />

      <TotpSetup enabled={user.totpEnabled} />

      {hasScannerPin && <ScannerPinForm locked={pinLocked} />}
    </div>
  )
}
