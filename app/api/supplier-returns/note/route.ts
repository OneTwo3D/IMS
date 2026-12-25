import { NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { parseSupplierReturnIds } from '@/lib/domain/purchasing/supplier-return-shipping'
import { loadReturnsNote, renderReturnsNote } from '@/lib/purchasing/supplier-returns-note'

/** The returns note for the chosen returns of one supplier: `?ids=a,b,c`. */
export async function GET(req: Request) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'purchasing.receive')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const raw = new URL(req.url).searchParams.get('ids') ?? ''
  const parsed = parseSupplierReturnIds(raw.split(',').map((value) => value.trim()).filter(Boolean))
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })

  const loaded = await loadReturnsNote(parsed.ids)
  if (!loaded.ok) return NextResponse.json({ error: loaded.error }, { status: loaded.status })
  const buffer = await renderReturnsNote(loaded.data)
  return new NextResponse(new Uint8Array(buffer), {
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="Returns-Note.pdf"' },
  })
}
