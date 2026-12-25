'use client'

import { useState } from 'react'
import { useStepUpReauth } from '@/components/auth/use-step-up-reauth'
import { fetchExportWithStepUp } from '@/lib/export/fetch-export-with-step-up'

/** Downloads a personal-data export, showing the sign-in prompt when the server asks for one. Render only for roles that may export. */
export function PersonalDataDownload({ url, children }: {
  url: string
  children: (controls: { start: () => void; busy: boolean }) => React.ReactNode
}) {
  const { promptReauth, stepUpDialog } = useStepUpReauth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function download() {
    setBusy(true)
    setError('')
    const result = await fetchExportWithStepUp(url, { promptReauth })
    setBusy(false)
    if (result.status === 'error') setError(result.error)
    if (result.status !== 'ok') return
    const link = document.createElement('a')
    link.href = URL.createObjectURL(result.blob)
    link.download = result.filename
    link.click()
    URL.revokeObjectURL(link.href)
  }

  return (
    <>
      {children({ start: () => { void download() }, busy })}
      {error && <span role="alert" className="text-sm text-destructive">{error}</span>}
      {stepUpDialog}
    </>
  )
}
