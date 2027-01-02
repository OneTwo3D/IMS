import Link from 'next/link'
import { getReturnCasesOf } from '@/app/actions/return-cases'
import { buttonVariants } from '@/components/ui/button-variants'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { nextStepLine, stageLabel } from '@/lib/domain/returns/next-step'
import { StatusBadge, ToneBadge } from '@/components/ui/status-badge'

/** The return cases of one order or one customer. Nothing is drawn where there is nothing to show or to do. */
export async function ReturnCasesCard(props: { orderId: string } | { customerId: string }) {
  const orderId = 'orderId' in props ? props.orderId : null
  const { cases, total, enabled, canOpen } = await getReturnCasesOf(orderId === null ? { customerId: (props as { customerId: string }).customerId } : { orderId })
  const openHere = canOpen && orderId !== null
  if (cases.length === 0 && !openHere) return null
  return (
    <Card>
      <CardHeader><CardTitle>Returns (RMA)</CardTitle></CardHeader>
      <CardContent className="space-y-2">
        {!enabled && <p className="text-sm text-muted-foreground">The Returns (RMA) section is switched off.</p>}
        {cases.length > 0 && (
          <ul className="space-y-1 text-sm">
            {cases.map((found) => (
              <li key={found.id} className="flex flex-wrap items-center gap-x-3">
                <Link href={`/sales/returns/${found.id}`} className="font-mono text-primary underline underline-offset-2">{found.number}</Link>
                <StatusBadge domain="returnStage" status={found.stage} label={stageLabel(found.stage, found.outcome)} size="sm" />
                {found.lateReasons.length > 0 && <ToneBadge tone="danger" size="sm" title={found.lateReasons.join('; ')}>Late</ToneBadge>}
                <span className="text-muted-foreground">{nextStepLine(found.nextStep)}</span>
              </li>
            ))}
          </ul>
        )}
        {total > cases.length && <p className="text-sm text-muted-foreground">Showing {cases.length} of {total} cases, open ones first. <Link href="/sales/returns" className="underline underline-offset-2">Find the others in Returns (RMA)</Link>.</p>}
        {openHere && <Link href={`/sales/returns/new?order=${orderId}`} className={buttonVariants({ variant: 'outline', size: 'sm' })}>Open return or refund</Link>}
      </CardContent>
    </Card>
  )
}
