'use client'

import { useState, useTransition } from 'react'
import { Check, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { savePublicAppUrl } from '@/app/actions/settings'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { normalizePublicAppUrl } from '@/lib/domain/settings/public-app-url-input'
import { resolveSettingSaveView } from '@/lib/domain/settings/setting-save-outcome'

type Props = {
  currentValue: string
  source: 'settings' | 'none'
  suggestedValue?: string
  /** The app cannot change the crontab on this server: saving applies nothing to it. */
  manualCrontab?: boolean
}

export function PublicAppUrlSettings({ currentValue, source, suggestedValue, manualCrontab = false }: Props) {
  const [isPending, startTransition] = useTransition()
  const [value, setValue] = useState(currentValue || suggestedValue || '')
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  /** Saved, but the scheduler is behind. Not an error — see handleSave. */
  const [schedulerWarning, setSchedulerWarning] = useState('')
  const { promptReauth, stepUpDialog } = useStepUpReauth()

  function handleSave() {
    setSaved(false)
    setError('')
    setSchedulerWarning('')

    startTransition(async () => {
      try {
        // Immediate feedback only. The SAME function is the server action's gate, so a value that
        // slips past here is still refused there rather than stored.
        const normalized = normalizePublicAppUrl(value)
        if (!normalized.ok) {
          setError(normalized.error)
          return
        }

        // ONE round trip (o3d-osl8 round 9, finding 1). The write, the audit row, the cache
        // revalidation and the crontab reconciliation are all inside the action, which classifies
        // its own post-commit failures instead of rejecting. The screen renders the outcome; it
        // does not reconstruct it. Reaching this catch now means the outcome is genuinely unknown.
        let result = await savePublicAppUrl(normalized.url)
        if (isFreshAuthFailure(result) && (await promptReauth())) result = await savePublicAppUrl(normalized.url)
        const view = resolveSettingSaveView({
          result,
          what: 'The Public App URL',
        })
        if (!view.committed) {
          setError(view.error)
          return
        }
        setSchedulerWarning(view.warning)
        setSaved(true)
        setTimeout(() => setSaved(false), 2000)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to save app URL')
      }
    })
  }

  return (
    <div className="space-y-3">
      {stepUpDialog}
      <p className="text-xs text-muted-foreground">
        Configure the public base URL used for external callbacks and generated cron targets.
        {' '}Current source: <span className="font-medium">{source}</span>.
      </p>
      {!currentValue && suggestedValue && (
        <p className="text-xs text-muted-foreground">
          Suggested from this request: <span className="font-medium">{suggestedValue}</span>
        </p>
      )}
      <div className="max-w-xl space-y-1.5">
        <Label className="text-xs">Public App URL</Label>
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="https://ims.example.com"
          className="h-9 font-mono"
          autoComplete="off"
        />
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={handleSave} disabled={isPending}>
          {isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
          {manualCrontab ? 'Save' : 'Save & Apply'}
        </Button>
        {saved && (
          <span className="text-sm text-green-600 flex items-center gap-1">
            <Check className="h-3 w-3" />
            Saved
          </span>
        )}
        {error && <span className="text-sm text-destructive">{error}</span>}
      </div>
      {schedulerWarning && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">{schedulerWarning}</p>
      )}
    </div>
  )
}
