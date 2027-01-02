'use client'

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import {
  confirmShopTaxMatches,
  getShopTaxMatchesToConfirm,
  type ShopTaxMatch,
  type ShopTaxMatchConfirmation,
  type ShopTaxMatchList,
  type ShopTaxMatchSide,
} from '@/app/actions/tax-match-confirm'

function Side({ side, area }: { side: ShopTaxMatchSide; area?: string }) {
  return (
    <div className="space-y-0.5">
      <p className="font-medium">{side.name || '(no name)'}</p>
      <p className="text-muted-foreground">
        {side.percent === null ? '?' : `${Number(side.percent.toFixed(4))}%`} · Country {side.country || 'any'} · State {side.state || 'none'} · Class {side.taxClass || '?'}
      </p>
      {area && <p className="text-muted-foreground">{area}</p>}
    </div>
  )
}

function areaOf(shop: ShopTaxMatch['shop']): string {
  return [shop.postcode && `Postcode ${shop.postcode}`, shop.city && `City ${shop.city}`].filter(Boolean).join(' · ')
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function resultText(res: ShopTaxMatchConfirmation): string {
  const parts = [`${count(res.confirmed, 'match', 'matches')} confirmed.`]
  if (res.alreadyConfirmed > 0) parts.push(`${res.alreadyConfirmed} already confirmed.`)
  if (res.changed.length > 0) parts.push(`Not confirmed because something changed since the list was shown: shop rate ${res.changed.join(', ')}. Check the list again.`)
  if (res.needsOwnConfirm.length > 0) parts.push(`Confirm these one at a time: shop rate ${res.needsOwnConfirm.join(', ')}.`)
  return parts.join(' ')
}

/**
 * Confirms which shop tax rate is which IMS tax rate. Nothing is read from the shop until the button is pressed, and nothing is ever written to it.
 */
export function ShopTaxMatchConfirmCard({ canConfirm }: { canConfirm: boolean }) {
  const [list, setList] = useState<ShopTaxMatchList | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  async function load(keepMessage = false) {
    setBusy('load')
    if (!keepMessage) setMessage(null)
    try {
      setList(await getShopTaxMatchesToConfirm())
    } catch {
      setList(null)
      setMessage({ kind: 'error', text: 'The matches could not be loaded. You may not have permission, or your session has ended.' })
    } finally {
      setBusy(null)
    }
  }

  async function confirm(key: string, matches: ShopTaxMatch[]) {
    setBusy(key)
    setMessage(null)
    try {
      const res = await confirmShopTaxMatches(matches.map(({ wooId, imsRateId, fingerprint }) => ({ wooId, imsRateId, fingerprint })))
      setMessage(res.success
        ? { kind: res.changed.length + res.needsOwnConfirm.length > 0 ? 'error' : 'ok', text: resultText(res) }
        : { kind: 'error', text: res.error ?? 'The matches could not be saved.' })
      await load(true)
    } catch {
      setMessage({ kind: 'error', text: 'The matches could not be saved. You may not have permission, or your session has ended.' })
      setBusy(null)
    }
  }

  function confirmOne(match: ShopTaxMatch) {
    if (match.concerns.length > 0 && !window.confirm(`Confirm shop rate ${match.wooId} as "${match.ims.name}"?\n\n${match.concerns.join('\n')}`)) return
    void confirm(match.wooId, [match])
  }

  const matches = list?.matches ?? []
  const clear = matches.filter((m) => m.concerns.length === 0)

  return (
    <Card className="p-4 space-y-3">
      <div>
        <h3 className="text-sm font-semibold">Confirm matches</h3>
        <p className="text-xs text-muted-foreground mt-0.5">
          Confirm that each matched shop tax rate really is the IMS tax rate beside it. This is recorded in IMS only; nothing is sent to the shop.
          A confirmed shop rate is treated as that IMS rate, including when IMS is later allowed to update the shop’s tax rates.
          Shop rates with no match yet are not listed: match them under Store rate mapping first.
          {canConfirm ? '' : ' Only an administrator can confirm.'}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void load()}>
          {busy === 'load' && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}Show matches to confirm
        </Button>
        {canConfirm && clear.length > 0 && (
          <Button type="button" size="sm" disabled={busy !== null} onClick={() => void confirm('all', clear)}>
            {busy === 'all' && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}Confirm all clear matches ({clear.length})
          </Button>
        )}
      </div>

      {message && <p role="status" className={`text-xs ${message.kind === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}>{message.text}</p>}
      {list?.error && <p role="status" className="text-xs text-destructive">{list.error}</p>}
      {list && !list.error && matches.length === 0 && <p className="text-xs text-muted-foreground italic">No matches are waiting to be confirmed.</p>}

      {matches.length > 0 && (
        <Table className="rounded-md border">
          <TableHeader className="bg-muted/50">
            <TableRow>
              <TableHead className="text-xs">Shop rate</TableHead>
              <TableHead className="text-xs">IMS tax rate</TableHead>
              <TableHead className="text-xs">To check</TableHead>
              <TableHead className="w-24"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {matches.map((match) => (
              <TableRow key={match.wooId} className={match.concerns.length > 0 ? 'bg-amber-50/50 dark:bg-amber-950/20' : undefined}>
                <TableCell className="text-xs align-top whitespace-normal">
                  <p className="font-mono text-muted-foreground">Id {match.wooId}</p>
                  <Side side={match.shop} area={areaOf(match.shop)} />
                </TableCell>
                <TableCell className="text-xs align-top whitespace-normal"><Side side={match.ims} /></TableCell>
                <TableCell className="text-xs align-top whitespace-normal">
                  {match.concerns.length === 0 ? <p>Clear</p> : match.concerns.map((c) => <p key={c} className="text-amber-800 dark:text-amber-200">{c}</p>)}
                  {match.notes.map((n) => <p key={n} className="text-muted-foreground">{n}</p>)}
                </TableCell>
                <TableCell className="align-top">
                  {canConfirm && <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => confirmOne(match)} aria-label={`Confirm the match of shop rate ${match.wooId}`}>
                    {busy === match.wooId && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}Confirm
                  </Button>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  )
}
