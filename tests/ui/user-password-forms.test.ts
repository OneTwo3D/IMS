import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import React, { createElement, type ReactNode } from 'react'

import { MIN_PASSWORD_LENGTH, PASSWORD_RULES_HINT } from '@/lib/security/password-policy'
import { mountClientComponent } from '../fixtures/render-client-component'

/**
 * Add User, Edit User and Change Password check the fields in the browser first. For the two user forms that also means:
 * no server call and no "Confirm it's you" prompt until the form is right. The server checks are not covered here.
 */
const calls = { create: 0, update: 0, reauth: 0, changePassword: 0 }
const focused: string[] = []
const passthrough = ({ children }: { children?: ReactNode }) => createElement('div', null, children)
const freshAuth = { success: false, code: 'fresh_auth_required' }

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh: () => undefined, push: () => undefined }) } })
mock.module('next-auth/react', { namedExports: { useSession: () => ({ update: async () => undefined }) } })
mock.module('@/components/ui/dialog', {
  namedExports: { Dialog: passthrough, DialogContent: passthrough, DialogHeader: passthrough, DialogTitle: passthrough, DialogFooter: passthrough },
})
mock.module('@/components/providers/timezone-provider', { namedExports: { useFormatDateTime: () => () => 'a date' } })
mock.module('@/components/auth/use-step-up-reauth', {
  namedExports: {
    useStepUpReauth: () => ({ promptReauth: async () => { calls.reauth += 1; return false }, stepUpDialog: null }),
    isFreshAuthFailure: (result: { code?: string }) => result.code === 'fresh_auth_required',
  },
})
mock.module('@/app/actions/users', {
  namedExports: {
    createUser: async () => { calls.create += 1; return freshAuth },
    updateUser: async () => { calls.update += 1; return freshAuth },
    deleteUser: async () => ({ success: true }),
  },
})
mock.module('@/app/actions/profile', {
  namedExports: {
    changePassword: async () => { calls.changePassword += 1; return { success: false, error: 'server said no' } },
    updateProfile: async () => ({ success: true }),
    updatePictureUrl: async () => ({ success: true }),
  },
})
mock.module('@/components/profile/passkey-manager', { namedExports: { PasskeyManager: () => null } })

Object.defineProperty(globalThis, 'document', {
  configurable: true,
  value: { getElementById: (id: string) => (id === 'profile-actions' ? null : { focus: () => focused.push(id) }) },
})

type Props = Record<string, unknown> & { onChange?: (e: { target: { value: string } }) => void }

function byId(node: unknown, id: string): Props | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = byId(child, id)
      if (hit) return hit
    }
    return null
  }
  const props = (node as { props?: Props } | null)?.props
  if (!props) return null
  return props.id === id && typeof (node as { type?: unknown }).type !== 'string' ? props : byId(props.children, id)
}

const user = { id: 'u1', name: 'Pat', email: 'pat@example.com', role: 'WAREHOUSE', supplierId: null, supplierName: null, active: true, totpEnabled: false, lastLoginAt: null, createdAt: '2026-01-01T00:00:00.000Z' }

async function mountUsers() {
  Object.assign(calls, { create: 0, update: 0, reauth: 0, changePassword: 0 })
  focused.length = 0
  const { UsersClient } = await import('@/app/(dashboard)/settings/users/users-client')
  const mounted = mountClientComponent(UsersClient, { users: [user], suppliers: [{ id: 's1', name: 'Supplier One' }] })
  const control = (label: string) => mounted.render().controls.find((c) => c.label === label)
  const type = (id: string, value: string) => byId(mounted.render().tree, id)!.onChange!({ target: { value } })
  return { mounted, control, type }
}

test('Add User: an empty form marks every required field, focuses the first and asks for nothing', async () => {
  const { mounted, control } = await mountUsers()
  await mounted.click(control('Add User'))
  await mounted.click(control('Create User'))
  const { tree, html } = mounted.render()
  assert.deepEqual(calls, { create: 0, update: 0, reauth: 0, changePassword: 0 })
  assert.match(html, /Name is required/)
  assert.match(html, /Email is required/)
  assert.match(html, /Password is required/)
  for (const field of ['name', 'email', 'password']) {
    const props = byId(tree, `add-user-${field}`)!
    assert.equal(props['aria-invalid'], true, field)
    assert.ok(String(props['aria-describedby']).split(' ').includes(`add-user-${field}-error`), field)
    assert.match(html, new RegExp(`for="add-user-${field}"`))
  }
  assert.deepEqual(focused, ['add-user-name'])
})

test('Add User: a bad address, a weak password and a supplier user without a supplier are stopped in the browser', async () => {
  const { mounted, control, type } = await mountUsers()
  await mounted.click(control('Add User'))
  type('add-user-name', 'Sam')
  type('add-user-email', 'sam')
  type('add-user-password', 'Short1!')
  await mounted.click(control('Create User'))
  let html = mounted.render().html
  assert.match(html, /Enter an email address like name@example\.com/)
  assert.match(html, new RegExp(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`))
  assert.deepEqual(focused, ['add-user-email'])

  type('add-user-email', 'sam@example.com')
  type('add-user-password', 'Correct-Horse-42!')
  const role = mounted.render().controls.find((c) => c.onChange && c.label.includes('Read Only —'))
  await mounted.select(role, 'SUPPLIER')
  await mounted.click(control('Create User'))
  html = mounted.render().html
  assert.match(html, /Select a supplier/)
  assert.equal(calls.create, 0)

  type('add-user-supplierId', 's1')
  await mounted.click(control('Create User'))
  assert.equal(calls.create, 1, 'the valid form reaches the server')
  assert.equal(calls.reauth, 1, 'and only then is the identity confirmation asked for')
})

test('Edit User: a weak new password or an empty name is stopped before the server; a blank password is allowed', async () => {
  const { mounted, type } = await mountUsers()
  const pencil = () => mounted.render().controls.find((c) => c.onClick && c.label === '')!
  await mounted.click(pencil())
  const save = () => mounted.render().controls.find((c) => c.label === 'Save Changes')
  type('edit-user-name', ' ')
  type('edit-user-password', 'password')
  await mounted.click(save())
  const { html, tree } = mounted.render()
  assert.match(html, /Name is required/)
  assert.match(html, new RegExp(`at least ${MIN_PASSWORD_LENGTH} characters`))
  assert.equal(byId(tree, 'edit-user-password')!['aria-invalid'], true)
  assert.deepEqual(focused, ['edit-user-name'])
  assert.deepEqual(calls, { create: 0, update: 0, reauth: 0, changePassword: 0 })

  type('edit-user-name', 'Pat')
  type('edit-user-password', '')
  await mounted.click(save())
  assert.equal(calls.update, 1)
})

test('Change Password uses the real rules, not eight characters', async () => {
  Object.assign(calls, { changePassword: 0 })
  focused.length = 0
  const { ProfileForm } = await import('@/components/profile/profile-form')
  const mounted = mountClientComponent(ProfileForm, { user: { id: 'u1', name: 'Pat', email: 'pat@example.com', role: 'ADMIN', pictureUrl: null, totpEnabled: false, createdAt: '2026-01-01T00:00:00.000Z' } })
  await mounted.click(mounted.render().controls.find((c) => c.label === 'Change Password'))
  const type = (id: string, value: string) => byId(mounted.render().tree, id)!.onChange!({ target: { value } })
  const submit = () => mounted.render().controls.filter((c) => c.label === 'Change Password').at(-1)
  assert.ok(mounted.render().html.includes(PASSWORD_RULES_HINT))

  type('profile-new-password', 'Abcdef1!')
  type('profile-confirm-password', 'Abcdef1!')
  await mounted.click(submit())
  assert.match(mounted.render().html, new RegExp(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`))
  assert.deepEqual(focused, ['profile-new-password'])
  assert.equal(calls.changePassword, 0)

  type('profile-new-password', 'Correct-Horse-42!')
  await mounted.click(submit())
  assert.match(mounted.render().html, /Passwords do not match/)
  assert.equal(focused.at(-1), 'profile-confirm-password')
  assert.equal(calls.changePassword, 0)

  type('profile-confirm-password', 'Correct-Horse-42!')
  await mounted.click(submit())
  assert.equal(calls.changePassword, 1)
})

test('no password form writes its own length, and the shared policy file stays safe for the browser', () => {
  for (const file of ['app/(dashboard)/settings/users/users-client.tsx', 'components/profile/profile-form.tsx', 'components/auth/reset-password-form.tsx']) {
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /(Min|Minimum|least) \d+ characters|\.length < \d/, file)
    assert.match(source, /from '@\/lib\/security\/password-policy'/, file)
  }
  assert.doesNotMatch(readFileSync('lib/security/password-policy.ts', 'utf8'), /^\s*import\s|\brequire\(/m)
  const validation = readFileSync('app/(dashboard)/settings/users/user-form-validation.ts', 'utf8')
  assert.deepEqual([...validation.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]), ['@/lib/security/password-policy'])
})
