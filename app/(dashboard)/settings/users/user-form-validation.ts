// Browser-side checks for the Add User and Edit User forms, run before the identity confirmation.
// The server (app/actions/users.ts) checks again and stays authoritative. Client-safe imports only.
import { validateUserPassword } from '@/lib/security/password-policy'

export type UserFormField = 'name' | 'email' | 'password' | 'supplierId'
export type UserFormErrors = Partial<Record<UserFormField, string>>

/** On screen order: focus goes to the first field in this list that has an error. */
const FIELD_ORDER: readonly UserFormField[] = ['name', 'email', 'password', 'supplierId']

// The same loose shape a browser's own e-mail field accepts: something@something, no spaces.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+$/

function emailError(email: string): string | undefined {
  if (!email.trim()) return 'Email is required'
  if (!EMAIL_SHAPE.test(email.trim())) return 'Enter an email address like name@example.com'
  return undefined
}

function withoutEmpty(errors: UserFormErrors): UserFormErrors {
  return Object.fromEntries(Object.entries(errors).filter(([, message]) => message)) as UserFormErrors
}

export function validateNewUser(form: { name: string; email: string; password: string; role: string; supplierId: string }): UserFormErrors {
  return withoutEmpty({
    name: form.name.trim() ? undefined : 'Name is required',
    email: emailError(form.email),
    password: form.password ? validateUserPassword(form.password) ?? undefined : 'Password is required',
    supplierId: form.role === 'SUPPLIER' && !form.supplierId ? 'Select a supplier' : undefined,
  })
}

/** An unchanged e-mail address is not judged again, and a blank password keeps the current one. */
export function validateUserEdit(form: { name: string; email: string; password: string }, current: { email: string }): UserFormErrors {
  return withoutEmpty({
    name: form.name.trim() ? undefined : 'Name is required',
    email: form.email === current.email ? undefined : emailError(form.email),
    password: form.password ? validateUserPassword(form.password) ?? undefined : undefined,
  })
}

export function firstInvalidField(errors: UserFormErrors): UserFormField | undefined {
  return FIELD_ORDER.find((field) => errors[field])
}
