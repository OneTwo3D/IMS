import type { Metadata } from 'next'
import { authorizePage } from '@/lib/auth/server'
import { AccessDenied } from '@/components/auth/access-denied'
import { listMobileDevices } from '@/app/actions/mobile-devices'
import { getSettingValue } from '@/lib/settings-store'
import { DevicesClient } from './devices-client'

export const metadata: Metadata = { title: 'Scanners' }

export default async function DevicesPage() {
  const gate = await authorizePage('settings.users')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />

  const [devices, apiEnabled] = await Promise.all([
    listMobileDevices(),
    getSettingValue('mobile_api_enabled').then((value) => value === 'true'),
  ])

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-semibold">Scanners</h1>
        <p className="mt-1 text-sm text-muted-foreground">Pair handheld scanners, revoke them, and set the PIN you sign in with on a scanner.</p>
      </div>
      <DevicesClient devices={devices} apiEnabled={apiEnabled} />
    </div>
  )
}
