'use client'

import { useState, useEffect, useTransition, useRef } from 'react'
import { useRouter } from 'next/navigation'
import {
  Download, Upload, Trash2, Loader2, Check, X, AlertTriangle,
  HardDrive, Cloud, Server, RefreshCw,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { listBackups, deleteBackup, type BackupEntry } from '@/app/actions/backup'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useStepUpReauth, isFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { useFormatDateTime } from '@/components/providers/timezone-provider'

function fmtSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function BackupRestore() {
  const formatDateTime = useFormatDateTime()
  const fmtDate = (iso: string) =>
    formatDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [backups, setBackups] = useState<BackupEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [msg, setMsg] = useState<{ text: string; isError: boolean } | null>(null)
  const [creating, setCreating] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [uploading, setUploading] = useState<string | null>(null)
  const [showRestore, setShowRestore] = useState<{ filename: string } | null>(null)
  const [showUploadRestore, setShowUploadRestore] = useState(false)
  const [showDelete, setShowDelete] = useState<BackupEntry | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [restoreConfirm, setRestoreConfirm] = useState('')
  const [restoreToken, setRestoreToken] = useState('')
  const [restoreTokenStatus, setRestoreTokenStatus] = useState<string | null>(null)
  const [sendingRestoreToken, setSendingRestoreToken] = useState(false)
  const [uploadRestoreFile, setUploadRestoreFile] = useState<File | null>(null)
  const [uploadManifestFile, setUploadManifestFile] = useState<File | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const manifestFileRef = useRef<HTMLInputElement>(null)

  const { promptReauth, stepUpDialog } = useStepUpReauth()

  // The /api/backup/restore endpoint requires a fresh admin session; on staleness
  // it returns 403 {code:'fresh_auth_required'}. Prompt step-up re-auth and retry once.
  async function restoreFetch(init?: RequestInit): Promise<{ ok: boolean; status: number; data: { email?: string; error?: string; code?: string } }> {
    let res = await fetch('/api/backup/restore', init)
    let data = await res.json().catch(() => ({}))
    if (!res.ok && res.status === 403 && data?.code === 'fresh_auth_required' && (await promptReauth())) {
      res = await fetch('/api/backup/restore', init)
      data = await res.json().catch(() => ({}))
    }
    return { ok: res.ok, status: res.status, data }
  }

  const refreshList = () => listBackups().then(setBackups)

  useEffect(() => { refreshList().then(() => setLoading(false)).catch(() => setLoading(false)) }, [])

  async function handleCreate() {
    setMsg(null)
    setCreating(true)
    try {
      let res = await fetch('/api/backup/create', { method: 'POST' })
      if (res.status === 403 && (await res.clone().json().catch(() => ({})))?.code === 'fresh_auth_required' && (await promptReauth())) {
        res = await fetch('/api/backup/create', { method: 'POST' })
      }
      if (res.ok) {
        // Download the file
        const blob = await res.blob()
        const filename = res.headers.get('content-disposition')?.match(/filename="(.+)"/)?.[1] ?? 'backup.sql'
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = filename
        a.click()
        URL.revokeObjectURL(a.href)
        setMsg({ text: 'Backup created and downloaded.', isError: false })
        await refreshList()
      } else {
        const data = await res.json()
        setMsg({ text: data.error ?? 'Backup failed.', isError: true })
      }
    } catch {
      setMsg({ text: 'Backup failed.', isError: true })
    } finally {
      setCreating(false)
    }
  }

  async function sendRestoreTokenEmail() {
    setSendingRestoreToken(true)
    setRestoreTokenStatus(null)
    try {
      const { ok, data } = await restoreFetch()
      if (ok) {
        setRestoreTokenStatus(`Confirmation code emailed to ${data.email}.`)
      } else {
        setRestoreTokenStatus(data.error ?? 'Failed to send confirmation email.')
      }
    } catch {
      setRestoreTokenStatus('Failed to send confirmation email.')
    } finally {
      setSendingRestoreToken(false)
    }
  }

  async function handleRestore(filename: string) {
    if (restoreConfirm !== 'RESTORE' || restoreToken.trim().length < 6) return
    setRestoring(true)
    setMsg(null)
    try {
      const formData = new FormData()
      formData.append('filename', filename)
      formData.append('confirmationPhrase', restoreConfirm)
      formData.append('restoreToken', restoreToken.trim().toUpperCase())
      const { ok, data } = await restoreFetch({ method: 'POST', body: formData })
      if (ok) {
        setMsg({ text: 'Database restored successfully. Please refresh.', isError: false })
        setShowRestore(null)
        setRestoreConfirm('')
        setRestoreToken('')
        setRestoreTokenStatus(null)
        router.refresh()
      } else {
        setMsg({ text: data.error ?? 'Restore failed.', isError: true })
      }
    } catch {
      setMsg({ text: 'Restore failed.', isError: true })
    } finally {
      setRestoring(false)
    }
  }

  async function handleUploadRestore() {
    if (!uploadRestoreFile || !uploadManifestFile) return
    if (restoreConfirm !== 'RESTORE' || restoreToken.trim().length < 6) return
    setRestoring(true)
    setMsg(null)
    try {
      const formData = new FormData()
      formData.append('file', uploadRestoreFile)
      formData.append('manifestFile', uploadManifestFile)
      formData.append('confirmationPhrase', restoreConfirm)
      formData.append('restoreToken', restoreToken.trim().toUpperCase())
      const { ok, data } = await restoreFetch({ method: 'POST', body: formData })
      if (ok) {
        setMsg({ text: 'Database restored from uploaded file. Please refresh.', isError: false })
        setShowUploadRestore(false)
        setRestoreConfirm('')
        setRestoreToken('')
        setRestoreTokenStatus(null)
        setUploadRestoreFile(null)
        setUploadManifestFile(null)
        router.refresh()
      } else {
        setMsg({ text: data.error ?? 'Restore failed.', isError: true })
      }
    } catch {
      setMsg({ text: 'Restore failed.', isError: true })
    } finally {
      setRestoring(false)
      if (fileRef.current) fileRef.current.value = ''
      if (manifestFileRef.current) manifestFileRef.current.value = ''
    }
  }

  async function handleDelete(filename: string, typedName: string) {
    startTransition(async () => {
      setMsg(null)
      setDeleteError(null)
      const confirmation = { confirmed: true, typedName } as const
      let result = await deleteBackup(filename, confirmation)
      if (isFreshAuthFailure(result) && (await promptReauth())) {
        result = await deleteBackup(filename, confirmation)
      }
      if (!result.success) {
        setDeleteError(result.error ?? 'Failed to delete backup.')
        return
      }
      setShowDelete(null)
      setMsg({ text: `Deleted backup ${filename}.`, isError: false })
      await refreshList()
    })
  }

  async function handleRemoteUpload(filename: string, target: 's3' | 'sftp') {
    setUploading(`${filename}-${target}`)
    setMsg(null)
    try {
      const send = () => fetch('/api/backup/upload-remote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename, target }),
      })
      let res = await send()
      let data = await res.json().catch(() => ({}))
      if (res.status === 403 && data?.code === 'fresh_auth_required' && (await promptReauth())) {
        res = await send()
        data = await res.json().catch(() => ({}))
      }
      if (res.ok) {
        setMsg({ text: `Uploaded to ${data.destination}`, isError: false })
      } else {
        setMsg({ text: data.error ?? 'Upload failed.', isError: true })
      }
    } catch {
      setMsg({ text: 'Upload failed.', isError: true })
    } finally {
      setUploading(null)
    }
  }

  return (
    <div className="space-y-4">
      {stepUpDialog}
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={handleCreate} disabled={creating}>
          {creating ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Download className="h-4 w-4 mr-1" />}
          Create Backup
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setShowUploadRestore(true)
            setRestoreConfirm('')
            setRestoreToken('')
            setUploadRestoreFile(null)
            setUploadManifestFile(null)
            void sendRestoreTokenEmail()
          }}
        >
          <Upload className="h-4 w-4 mr-1" />
          Restore from File
        </Button>
      </div>

      {msg && (
        <p className={`text-sm flex items-center gap-1 ${msg.isError ? 'text-destructive' : 'text-green-600'}`}>
          {msg.isError ? <X className="h-3 w-3" /> : <Check className="h-3 w-3" />}
          {msg.text}
        </p>
      )}

      {/* Backup list */}
      {loading ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
          <Loader2 className="h-3 w-3 animate-spin" />Loading backups...
        </div>
      ) : backups.length === 0 ? (
        <p className="text-sm text-muted-foreground">No backups yet. Create your first backup above.</p>
      ) : (
        <div className="space-y-1">
          {backups.map((b) => (
            <div key={b.filename} className="flex items-center justify-between py-2 px-2 rounded-md hover:bg-muted/50">
              <div className="flex items-center gap-2">
                <HardDrive className="h-4 w-4 text-muted-foreground" />
                <div>
                  <p className="text-sm font-mono">{b.filename}</p>
                  <p className="text-xs text-muted-foreground">{fmtSize(b.size)} &middot; {fmtDate(b.createdAt)}</p>
                </div>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => handleRemoteUpload(b.filename, 's3')}
                  disabled={uploading === `${b.filename}-s3`}
                  title="Upload to S3"
                  aria-label={`Upload ${b.filename} to S3`}
                >
                  {uploading === `${b.filename}-s3` ? <Loader2 className="h-3 w-3 animate-spin" /> : <Cloud className="h-3 w-3" />}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => handleRemoteUpload(b.filename, 'sftp')}
                  disabled={uploading === `${b.filename}-sftp`}
                  title="Upload via SFTP"
                  aria-label={`Upload ${b.filename} via SFTP`}
                >
                  {uploading === `${b.filename}-sftp` ? <Loader2 className="h-3 w-3 animate-spin" /> : <Server className="h-3 w-3" />}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => {
                    setShowRestore({ filename: b.filename })
                    setRestoreConfirm('')
                    setRestoreToken('')
                    void sendRestoreTokenEmail()
                  }}
                  title="Restore this backup"
                  aria-label={`Restore ${b.filename}`}
                >
                  <RefreshCw className="h-3 w-3" />
                </Button>
              </div>
              {/* Delete is labelled, separated from the restore icon by a divider and a gap, and confirmed in a dialog. */}
              <div className="ml-4 border-l pl-4">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs text-destructive"
                  onClick={() => { setDeleteError(null); setShowDelete(b) }}
                  disabled={isPending}
                  aria-label={`Delete ${b.filename}`}
                >
                  <Trash2 className="mr-1 h-3 w-3" aria-hidden="true" />
                  Delete
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={showDelete !== null}
        onOpenChange={(open) => { if (!open) setShowDelete(null) }}
        title="Delete backup"
        destructive
        confirmLabel="Delete backup"
        typedConfirmation={showDelete ? { expected: showDelete.filename, prompt: 'Type the backup name' } : undefined}
        pending={isPending}
        error={deleteError}
        onConfirm={(typed) => { if (showDelete) void handleDelete(showDelete.filename, typed) }}
        description={showDelete ? (
          <>
            <p>
              This permanently deletes the backup file <code className="rounded bg-muted px-1 text-xs">{showDelete.filename}</code> ({fmtSize(showDelete.size)},
              created {fmtDate(showDelete.createdAt)}) from this server, together with its manifest file if it has one.
            </p>
            <p>
              Copies already uploaded to S3 or SFTP are not touched. If this is the only copy, it cannot be recovered.
              {backups[0]?.filename === showDelete.filename ? ' This is the newest backup.' : ''}
            </p>
          </>
        ) : null}
      />

      {/* Restore from existing backup dialog */}
      {showRestore && (
        <Dialog open onOpenChange={() => {}}>
          <DialogContent showCloseButton={false} className="max-w-md sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-destructive">
                <AlertTriangle className="h-5 w-5" />
                Restore Database
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <div className="rounded-md border border-destructive/50 bg-destructive/5 p-3 text-sm">
                <p className="font-medium text-destructive">This will overwrite the current database.</p>
                <p className="text-muted-foreground mt-1">Restoring from: <code className="text-xs bg-muted px-1 rounded">{showRestore.filename}</code></p>
              </div>
              <div className="space-y-1.5">
                <Label>Type <code className="text-xs bg-muted px-1 rounded font-bold">RESTORE</code> to confirm</Label>
                <Input
                  value={restoreConfirm}
                  onChange={(e) => setRestoreConfirm(e.target.value)}
                  placeholder="RESTORE"
                  className="h-9 font-mono text-sm"
                  autoFocus
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label>Email confirmation code</Label>
                  <Button aria-label="Resend code" type="button" variant="outline" size="sm" onClick={() => void sendRestoreTokenEmail()} disabled={sendingRestoreToken || restoring}>
                    {sendingRestoreToken ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Resend code'}
                  </Button>
                </div>
                <Input
                  value={restoreToken}
                  onChange={(e) => setRestoreToken(e.target.value.replace(/[^a-fA-F0-9]/g, '').slice(0, 8).toUpperCase())}
                  placeholder="Email code"
                  className="h-9 font-mono text-sm tracking-[0.3em]"
                />
                {restoreTokenStatus && (
                  <p className="text-xs text-muted-foreground">{restoreTokenStatus}</p>
                )}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => { setShowRestore(null); setRestoreToken(''); setRestoreTokenStatus(null) }} disabled={restoring}>Cancel</Button>
              <Button variant="destructive" onClick={() => handleRestore(showRestore.filename)} disabled={restoring || restoreConfirm !== 'RESTORE' || restoreToken.trim().length < 6}>
                {restoring && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
                Confirm Restore
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* Restore from uploaded file dialog */}
      {showUploadRestore && (
        <Dialog open onOpenChange={() => {}}>
          <DialogContent showCloseButton={false} className="max-w-md sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-destructive">
                <AlertTriangle className="h-5 w-5" />
                Restore from File
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <div className="rounded-md border border-destructive/50 bg-destructive/5 p-3 text-sm">
                <p className="font-medium text-destructive">This will overwrite the current database.</p>
                <p className="text-muted-foreground mt-1">Upload a .sql backup file to restore.</p>
              </div>
              <div className="space-y-1.5">
                <Label>Type <code className="text-xs bg-muted px-1 rounded font-bold">RESTORE</code> to confirm</Label>
                <Input
                  value={restoreConfirm}
                  onChange={(e) => setRestoreConfirm(e.target.value)}
                  placeholder="RESTORE"
                  className="h-9 font-mono text-sm"
                  autoFocus
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label>Email confirmation code</Label>
                  <Button aria-label="Resend code" type="button" variant="outline" size="sm" onClick={() => void sendRestoreTokenEmail()} disabled={sendingRestoreToken || restoring}>
                    {sendingRestoreToken ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Resend code'}
                  </Button>
                </div>
                <Input
                  value={restoreToken}
                  onChange={(e) => setRestoreToken(e.target.value.replace(/[^a-fA-F0-9]/g, '').slice(0, 8).toUpperCase())}
                  placeholder="Email code"
                  className="h-9 font-mono text-sm tracking-[0.3em]"
                />
                {restoreTokenStatus && (
                  <p className="text-xs text-muted-foreground">{restoreTokenStatus}</p>
                )}
              </div>
              {restoreConfirm === 'RESTORE' && restoreToken.trim().length >= 6 && (
                <div className="space-y-1.5">
                  <Label>Select backup file</Label>
                  <Input
                    ref={fileRef}
                    type="file"
                    accept=".sql"
                    onChange={(e) => setUploadRestoreFile(e.target.files?.[0] ?? null)}
                    disabled={restoring}
                    className="h-9"
                  />
                </div>
              )}
              {restoreConfirm === 'RESTORE' && restoreToken.trim().length >= 6 && (
                <div className="space-y-1.5">
                  <Label>Select backup manifest</Label>
                  <Input
                    ref={manifestFileRef}
                    type="file"
                    accept=".manifest.json,application/json"
                    onChange={(e) => setUploadManifestFile(e.target.files?.[0] ?? null)}
                    disabled={restoring}
                    className="h-9"
                  />
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => { setShowUploadRestore(false); setRestoreToken(''); setRestoreTokenStatus(null); setUploadRestoreFile(null); setUploadManifestFile(null) }} disabled={restoring}>Cancel</Button>
              <Button variant="destructive" onClick={handleUploadRestore} disabled={restoring || restoreConfirm !== 'RESTORE' || restoreToken.trim().length < 6 || !uploadRestoreFile || !uploadManifestFile}>
                {restoring && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
                Confirm Restore
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
