import type { Metadata } from 'next'
import { authorizePage } from '@/lib/auth/server'
import { AccessDenied } from '@/components/auth/access-denied'
import { HelpLink } from '@/components/help/help-link'
import { HELP_TOPICS } from '@/lib/help/help-topics'
import { getMobilePushSettings, isOwnMobilePinLocked, listMobileDevices } from '@/app/actions/mobile-devices'
import { getSettingValue } from '@/lib/settings-store'
import { findLatestScannerApp } from '@/lib/mobile/app-download'
import { DevicesClient } from './devices-client'
import { ScannerAppDownload } from './scanner-app-download'
import { PushSettingsForm } from './push-settings-form'

export const metadata: Metadata = { title: 'Scanners' }

export default async function DevicesPage() {
  const gate = await authorizePage('settings.users')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />

  const [devices, apiEnabled, scannerApp, push, pinLocked] = await Promise.all([
    listMobileDevices(),
    getSettingValue('mobile_api_enabled').then((value) => value === 'true'),
    findLatestScannerApp(),
    getMobilePushSettings(),
    isOwnMobilePinLocked(),
  ])

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <HelpLink target={HELP_TOPICS.scanners} className="float-right ml-2" />
        <h1 className="text-2xl font-semibold">Scanners</h1>
        <p className="mt-1 text-sm text-muted-foreground">Pair handheld scanners, revoke them, and set the PIN you sign in with on a scanner.</p>
      </div>
      <DevicesClient devices={devices} apiEnabled={apiEnabled} pinLocked={pinLocked} />
      <PushSettingsForm settings={push} />
      <ScannerAppDownload app={scannerApp} />
    </div>
  )
}
