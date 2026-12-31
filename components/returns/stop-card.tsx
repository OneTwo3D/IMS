'use client'

/** Units a case does not want sent and nobody has confirmed as stopped. A person confirms them, some or all of a line. */
import { useRef, useState } from 'react'
import { confirmStoppedAction } from '@/app/actions/return-cases'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { ReturnCaseDetail } from '@/lib/domain/returns/detail'
import type { CaseRun } from '@/components/returns/run'
import { ProductIdentity } from '@/components/inventory/product-identity'

type Line = ReturnCaseDetail['toStop'][number]

export function StopCard({ caseId, lines, canConfirm, pending, run, errorOf, clearProblem }: {
  caseId: string
  lines: Line[]
  canConfirm: boolean
  pending: boolean
  run: CaseRun
  errorOf: (where: string) => string | null
  clearProblem: (where: string) => void
}) {
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [asking, setAsking] = useState<{ line: Line; units: string } | null>(null)
  // One id per thing asked for, so that asking again after a lost answer confirms nothing more.
  const ids = useRef(new Map<string, string>())
  const [failed, setFailed] = useState<string | null>(null)
  // A refusal stays readable when the line it was about is gone, with everything confirmed by someone else.
  const gone = failed && !lines.some((line) => `stop:${line.caseLineId}` === failed) ? errorOf(failed) : null
  if (lines.length === 0 && !gone) return null

  const confirm = ({ line, units }: { line: Line; units: string }) => {
    const what = `${line.caseLineId}:${units}:${line.units}`
    let requestId = ids.current.get(what)
    if (!requestId) ids.current.set(what, requestId = crypto.randomUUID())
    const forget = () => {
      setAsking(null)
      setTyped((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== line.caseLineId)))
    }
    run(`stop:${line.caseLineId}`, () => confirmStoppedAction(caseId, { lines: [{ caseLineId: line.caseLineId, units, remaining: line.units }], requestId }), 'Confirmed as not to be sent.', () => {
      ids.current.delete(what)
      forget()
    }, {
      lost: 'No answer came back, so IMS cannot tell whether this was saved. Press the button again: the same units are not confirmed twice.',
      // The figures the question was about may have changed: close it, so that it is asked again about what is on the page.
      refused: () => { setFailed(`stop:${line.caseLineId}`); forget() },
    })
  }

  return (
    <Card>
      <CardHeader><CardTitle>Stop before they ship</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm">
          IMS cannot tell whether the warehouse still sends these units, so a person has to confirm it. Ask the warehouse, or check that the parcel has not left, before you confirm. The order stays on hold until a refund takes these units off it.
        </p>
        {gone && <p role="alert" className="text-sm text-destructive">{gone}</p>}
        <ul className="divide-y">
          {lines.map((line) => {
            const units = typed[line.caseLineId] ?? String(line.units)
            const where = `stop:${line.caseLineId}`
            return (
              <li key={line.caseLineId} className="space-y-2 py-3 first:pt-0">
                <div className="min-w-0">
                  <ProductIdentity name={line.description} sku={line.sku} />
                  <p className="text-sm font-medium">{line.units} of {line.of} still to be stopped</p>
                </div>
                {canConfirm && (
                  <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); clearProblem(where); setAsking({ line, units: units.trim() }) }}>
                    <div className="w-32">
                      <Label htmlFor={`stop-${line.caseLineId}`} className="text-xs">Will not be sent</Label>
                      <Input id={`stop-${line.caseLineId}`} aria-label={`Units that will not be sent: ${line.description}`} inputMode="numeric" value={units} onChange={(event) => { clearProblem(where); setTyped((previous) => ({ ...previous, [line.caseLineId]: event.target.value })) }} />
                    </div>
                    <Button type="submit" disabled={pending}>Confirm stopped</Button>
                  </form>
                )}
                {asking?.line.caseLineId !== line.caseLineId && errorOf(where) && <p role="alert" className="text-sm text-destructive">{errorOf(where)}</p>}
              </li>
            )
          })}
        </ul>
      </CardContent>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(next) => { if (!next) setAsking(null) }}
        title={asking ? `Will ${asking.units} x ${asking.line.sku ?? asking.line.description} not be sent?` : ''}
        description="Confirm only if the warehouse will not send them. Money can then be requested for them."
        confirmLabel="Confirm stopped"
        destructive={false}
        pending={pending}
        error={asking ? errorOf(`stop:${asking.line.caseLineId}`) : null}
        onConfirm={() => { if (asking) confirm(asking) }}
      />
    </Card>
  )
}
