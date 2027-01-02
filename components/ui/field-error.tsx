/** The message under one field. Point the field's `aria-describedby` at `id` and set `aria-invalid`. */
export function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null
  return <p id={id} className="text-xs text-destructive">{message}</p>
}
