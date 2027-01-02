'use client'

import { useState, useTransition, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import { Camera, Loader2, Check, X, KeyRound, User, Shield } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar'
import { useSession } from 'next-auth/react'
import { updateProfile, changePassword, updatePictureUrl } from '@/app/actions/profile'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { PasskeyManager } from './passkey-manager'
import { ToneBadge } from '@/components/ui/status-badge'
import { FieldError } from '@/components/ui/field-error'
import { MIN_PASSWORD_LENGTH, PASSWORD_RULES_HINT, validateUserPassword } from '@/lib/security/password-policy'

type UserData = {
  id: string
  name: string
  email: string
  role: string
  pictureUrl: string | null
  totpEnabled: boolean
  createdAt: string
}

// The portal slot never changes after the page is rendered, so there is nothing to subscribe to.
const subscribeNever = () => () => {}

export function ProfileForm({ user }: { user: UserData }) {
  const formatDateTime = useFormatDateTime()
  const router = useRouter()
  const { update: updateSession } = useSession()
  const [isPending, startTransition] = useTransition()
  const fileRef = useRef<HTMLInputElement>(null)

  // Profile fields
  const [name, setName] = useState(user.name)
  const [email, setEmail] = useState(user.email)
  const [profileMsg, setProfileMsg] = useState<{ text: string; isError: boolean } | null>(null)

  // Password
  const [showPasswordDialog, setShowPasswordDialog] = useState(false)
  const [currentPw, setCurrentPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [pwMsg, setPwMsg] = useState<{ text: string; isError: boolean } | null>(null)
  const [pwErrors, setPwErrors] = useState<{ newPw?: string; confirmPw?: string }>({})

  // Picture
  const [pictureUrl, setPictureUrl] = useState(user.pictureUrl)
  const [uploading, setUploading] = useState(false)
  const [uploadMsg, setUploadMsg] = useState<{ text: string; isError: boolean } | null>(null)

  // Save lives in the page header (top-right), portaled into a slot the page provides
  // Read from the DOM with useSyncExternalStore: null on the server and during hydration, the slot element afterwards.
  const headerSlot = useSyncExternalStore(subscribeNever, () => document.getElementById('profile-actions'), () => null)

  // wms-connector-boundary-ok: pr-680-wms-connector-removal: joins first characters of the user's own name.
  const initials = name
    .split(' ')
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2)

  function handleSaveProfile() {
    setProfileMsg(null)
    startTransition(async () => {
      const result = await updateProfile({ name, email })
      if (result.success) {
        setProfileMsg({ text: 'Profile updated.', isError: false })
        router.refresh()
      } else {
        setProfileMsg({ text: result.error ?? 'Failed to update profile.', isError: true })
      }
    })
  }

  function handleChangePassword() {
    setPwMsg(null)
    const policyError = validateUserPassword(newPw)
    const errors = policyError ? { newPw: policyError } : newPw !== confirmPw ? { confirmPw: 'Passwords do not match' } : {}
    setPwErrors(errors)
    if (errors.newPw || errors.confirmPw) {
      document.getElementById(errors.newPw ? 'profile-new-password' : 'profile-confirm-password')?.focus()
      return
    }
    startTransition(async () => {
      const result = await changePassword({ currentPassword: currentPw, newPassword: newPw })
      if (result.success) {
        setPwMsg({ text: 'Password changed successfully.', isError: false })
        setCurrentPw(''); setNewPw(''); setConfirmPw('')
        setTimeout(() => setShowPasswordDialog(false), 1500)
      } else {
        setPwMsg({ text: result.error ?? 'Failed to change password.', isError: true })
      }
    })
  }

  async function handlePictureUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setUploading(true)
    setUploadMsg(null)
    try {
      const formData = new FormData()
      formData.append('file', file)
      const res = await fetch('/api/upload/avatar', { method: 'POST', body: formData })
      const data = await res.json()
      if (res.ok) {
        setPictureUrl(data.pictureUrl)
        await updateSession({ pictureUrl: data.pictureUrl })
        router.refresh()
        setUploadMsg({ text: 'Photo updated.', isError: false })
      } else {
        setUploadMsg({ text: data.error ?? 'Upload failed.', isError: true })
      }
    } catch {
      setUploadMsg({ text: 'Network error during upload.', isError: true })
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function handleRemovePicture() {
    startTransition(async () => {
      await updatePictureUrl(null)
      setPictureUrl(null)
      await updateSession({ pictureUrl: null })
      router.refresh()
      setUploadMsg(null)
    })
  }

  const ROLE_LABELS: Record<string, string> = {
    ADMIN: 'Administrator', WAREHOUSE: 'Warehouse Manager', FINANCE: 'Finance', READONLY: 'Read Only',
  }

  return (
    <div className="space-y-6">
      {headerSlot && createPortal(
        <>
          {profileMsg && (
            <p className={`text-sm flex items-center gap-1 ${profileMsg.isError ? 'text-destructive' : 'text-green-600'}`}>
              {profileMsg.isError ? <X className="h-3 w-3" /> : <Check className="h-3 w-3" />}
              {profileMsg.text}
            </p>
          )}
          <Button size="sm" onClick={handleSaveProfile} disabled={isPending}>
            {isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
            Save Changes
          </Button>
        </>,
        headerSlot,
      )}
      {/* Avatar section */}
      <Card className="p-6">
        <div className="flex items-center gap-6">
          <div className="relative group">
            <Avatar className="h-20 w-20" size="lg">
              {pictureUrl && <AvatarImage src={pictureUrl} alt={name} />}
              <AvatarFallback className="text-lg">{initials}</AvatarFallback>
            </Avatar>
            <button
              type="button" aria-label="Change profile picture"
              onClick={() => fileRef.current?.click()}
              className="absolute inset-0 flex items-center justify-center rounded-full bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
              disabled={uploading}
            >
              {uploading ? <Loader2 className="h-5 w-5 text-white animate-spin" /> : <Camera className="h-5 w-5 text-white" />}
            </button>
            <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" className="hidden" onChange={handlePictureUpload} />
          </div>
          <div>
            <h2 className="text-lg font-semibold">{name}</h2>
            <p className="text-sm text-muted-foreground">{email}</p>
            <p className="text-xs text-muted-foreground mt-1">{ROLE_LABELS[user.role] ?? user.role} &middot; Joined {formatDateTime(user.createdAt, { day: 'numeric', month: 'long', year: 'numeric' })}</p>
            <div className="flex items-center gap-2 mt-2">
              <Button variant="outline" size="sm" className="text-xs" onClick={() => fileRef.current?.click()} disabled={uploading}>
                {uploading ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Camera className="h-3 w-3 mr-1" />}
                {pictureUrl ? 'Change Photo' : 'Upload Photo'}
              </Button>
              {pictureUrl && (
                <Button variant="ghost" size="sm" className="text-xs text-destructive" onClick={handleRemovePicture} disabled={isPending}>
                  <X className="h-3 w-3 mr-1" />Remove
                </Button>
              )}
            </div>
            {uploadMsg && (
              <p className={`text-xs mt-1 ${uploadMsg.isError ? 'text-destructive' : 'text-green-600'}`}>{uploadMsg.text}</p>
            )}
          </div>
        </div>
      </Card>

      {/* Profile details */}
      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <User className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Profile Details</h2>
        </div>
        <div className="grid grid-cols-2 gap-4 max-w-lg">
          <div className="space-y-1.5">
            <Label>Name</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} className="h-9" />
          </div>
          <div className="space-y-1.5">
            <Label>Email</Label>
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="h-9" />
          </div>
          <div className="space-y-1.5">
            <Label>Role</Label>
            <Input value={ROLE_LABELS[user.role] ?? user.role} disabled className="h-9 bg-muted" />
          </div>
        </div>
      </Card>

      {/* Security */}
      <Card className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <Shield className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold">Security</h2>
        </div>
        <div className="space-y-4">
          <div className="flex items-center justify-between py-2 border-b">
            <div>
              <p className="text-sm font-medium">Password</p>
              <p className="text-xs text-muted-foreground">Change your account password</p>
            </div>
            <Button variant="outline" size="sm" onClick={() => { setShowPasswordDialog(true); setPwMsg(null); setPwErrors({}); setCurrentPw(''); setNewPw(''); setConfirmPw('') }}>
              <KeyRound className="h-3 w-3 mr-1" />Change Password
            </Button>
          </div>
          <div className="flex items-center justify-between py-2 border-b">
            <div>
              <p className="text-sm font-medium">Two-Factor Authentication</p>
              <p className="text-xs text-muted-foreground">{user.totpEnabled ? 'Enabled — your account is secured with TOTP' : 'Not enabled — add an extra layer of security'}</p>
            </div>
            <ToneBadge tone={user.totpEnabled ? 'success' : 'warning'} size="sm">
              {user.totpEnabled ? 'Enabled' : 'Disabled'}
            </ToneBadge>
          </div>
          <PasskeyManager />
        </div>
      </Card>

      {/* Password change dialog */}
      {showPasswordDialog && (
        <Dialog open onOpenChange={() => {}}>
          <DialogContent showCloseButton={false} className="max-w-sm sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>Change Password</DialogTitle>
            </DialogHeader>
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">Changing your password signs you out everywhere and removes your passkeys. You can add a passkey again afterwards.</p>
              <div className="space-y-1.5">
                <Label htmlFor="profile-current-password">Current Password</Label>
                <Input id="profile-current-password" type="password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} className="h-9" autoFocus />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="profile-new-password">New Password</Label>
                <Input
                  id="profile-new-password"
                  type="password"
                  autoComplete="new-password"
                  value={newPw}
                  onChange={(e) => { setNewPw(e.target.value); setPwErrors((c) => ({ ...c, newPw: undefined })) }}
                  className="h-9"
                  placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
                  aria-invalid={pwErrors.newPw ? true : undefined}
                  aria-describedby={pwErrors.newPw ? 'profile-new-password-hint profile-new-password-error' : 'profile-new-password-hint'}
                />
                <p id="profile-new-password-hint" className="text-xs text-muted-foreground">{PASSWORD_RULES_HINT}</p>
                <FieldError id="profile-new-password-error" message={pwErrors.newPw} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="profile-confirm-password">Confirm New Password</Label>
                <Input
                  id="profile-confirm-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPw}
                  onChange={(e) => { setConfirmPw(e.target.value); setPwErrors((c) => ({ ...c, confirmPw: undefined })) }}
                  className="h-9"
                  aria-invalid={pwErrors.confirmPw ? true : undefined}
                  aria-describedby={pwErrors.confirmPw ? 'profile-confirm-password-error' : undefined}
                />
                <FieldError id="profile-confirm-password-error" message={pwErrors.confirmPw} />
              </div>
              {pwMsg && (
                <p className={`text-sm ${pwMsg.isError ? 'text-destructive' : 'text-green-600'}`}>{pwMsg.text}</p>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowPasswordDialog(false)} disabled={isPending}>Cancel</Button>
              <Button onClick={handleChangePassword} disabled={isPending || !currentPw || !newPw}>
                {isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
                Change Password
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
