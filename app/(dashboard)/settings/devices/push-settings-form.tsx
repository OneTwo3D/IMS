'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { setMobilePushSettings } from '@/app/actions/mobile-devices'
import { useStepUpReauth, isFreshAuthFailure, type MaybeFreshAuthFailure } from '@/components/auth/use-step-up-reauth'

export function PushSettingsForm({ settings }: { settings: { enabled: boolean; titlePrefix: string; keyConfigured: boolean; keyMessage: string } }) {
  const router = useRouter()
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [pending, startTransition] = useTransition()
  const [enabled, setEnabled] = useState(settings.enabled)
  const [titlePrefix, setTitlePrefix] = useState(settings.titlePrefix)
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null)

  const save = () => startTransition(async () => {
    setMessage(null)
    let result = await setMobilePushSettings({ enabled, titlePrefix })
    if (isFreshAuthFailure(result as MaybeFreshAuthFailure) && (await promptReauth())) result = await setMobilePushSettings({ enabled, titlePrefix })
    setMessage(result.ok ? { text: 'Saved.', error: false } : { text: result.message ?? 'Could not save.', error: true })
    if (result.ok) router.refresh()
  })

  return (
    <section className="space-y-3">
      {stepUpDialog}
      <h2 className="text-lg font-medium">Notifications</h2>
      <p className="text-sm text-muted-foreground">
        Scanners can be told about new orders (with the order value), open actions, purchase orders booked in by the warehouse and return requests.
        The text is sent through Google. Which types a scanner gets is chosen in the app.
      </p>
      <p className={`text-sm ${settings.keyConfigured ? 'text-muted-foreground' : 'text-amber-700 dark:text-amber-300'}`}>{settings.keyMessage}</p>
      <div className="flex items-center gap-3">
        <Switch aria-label="Send notifications" checked={enabled} disabled={pending} onCheckedChange={setEnabled} />
        <span className="text-sm font-medium">Send notifications</span>
      </div>
      <div className="max-w-xs space-y-1">
        <Label htmlFor="mobile-push-prefix">Title prefix (for a test server, for example STAGE)</Label>
        <Input id="mobile-push-prefix" value={titlePrefix} maxLength={20} disabled={pending} onChange={(event) => setTitlePrefix(event.target.value)} />
      </div>
      <Button onClick={save} disabled={pending}>Save</Button>
      {message && <p role={message.error ? 'alert' : 'status'} className={`text-sm ${message.error ? 'text-destructive' : 'text-muted-foreground'}`}>{message.text}</p>}
    </section>
  )
}
