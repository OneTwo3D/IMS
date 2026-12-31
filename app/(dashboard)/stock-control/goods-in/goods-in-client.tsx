'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import {
  getGoodsInContents,
  moveStock,
  scrapStock,
  type GoodsInItem,
  type GoodsInTarget,
} from '@/app/actions/goods-in'
import { runKeyedAction, UnresolvedActions, type UnresolvedAction } from '@/lib/domain/inventory/keyed-action'
import { ProductIdentity } from '@/components/inventory/product-identity'
import { compareNameSkuId } from '@/lib/ui/by-product-name'

type Contents = Awaited<ReturnType<typeof getGoodsInContents>>
type Reason = { id: string; name: string }

type Props = {
  initialContents: Contents
  targets: GoodsInTarget[]
  reasons: Reason[]
}

type Notice = { ok: boolean; text: string }

type Booking = { sku: string; productId: string; qty: number; warehouseId: string } & (
  | { kind: 'move'; toWarehouseId: string; toName: string }
  | { kind: 'scrap'; reasonId: string; note: string }
)

function bookingLabel(b: Booking): string {
  return b.kind === 'move' ? `Move ${b.qty} × ${b.sku} to ${b.toName}` : `Scrap ${b.qty} × ${b.sku}`
}

function send(key: string, b: Booking) {
  return b.kind === 'move'
    ? moveStock({ requestKey: key, fromWarehouseId: b.warehouseId, toWarehouseId: b.toWarehouseId, lines: [{ productId: b.productId, qty: b.qty }] })
    : scrapStock({ requestKey: key, productId: b.productId, warehouseId: b.warehouseId, qty: b.qty, reasonId: b.reasonId, note: b.note })
}

const STALE_LIST_NOTE = '. It is booked, but the list could not be refreshed: reload the page before sorting more.'

export function GoodsInClient({ initialContents, targets, reasons }: Props) {
  const [contents, setContents] = useState(initialContents)
  const [scan, setScan] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [qty, setQty] = useState('1')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [scrapOpen, setScrapOpen] = useState(false)
  const [reasonId, setReasonId] = useState('')
  const [note, setNote] = useState('')
  const [pending, startTransition] = useTransition()
  // Bookings with no answer yet keep their key and payload here, across select and scan (see lib/domain/inventory/keyed-action.ts).
  const [store] = useState(() => new UnresolvedActions<Booking>())
  const [unresolved, setUnresolved] = useState<UnresolvedAction<Booking>[]>([])
  const scanRef = useRef<HTMLInputElement>(null)
  useEffect(() => { scanRef.current?.focus() }, [])

  const { warehouse, problem } = contents
  // By name on this screen. The action's own SKU order is also the scanner API's, so it is not changed there.
  const items = [...contents.items].sort((a, b) => compareNameSkuId({ ...a, id: a.productId }, { ...b, id: b.productId }))
  const selected = items.find((i) => i.productId === selectedId) ?? null
  const selectedBlocked = selected !== null && unresolved.some((u) => u.itemId === selected.productId)

  async function refresh() {
    setContents(await getGoodsInContents())
  }

  function select(item: GoodsInItem) {
    setSelectedId(item.productId)
    setQty('1')
    setScrapOpen(false)
    setNotice(null)
  }

  function onScan() {
    const code = scan.trim().toLowerCase()
    if (!code) return
    const hit = items.find((i) => i.barcode?.toLowerCase() === code || i.sku.toLowerCase() === code)
    if (hit) {
      select(hit)
    } else {
      setSelectedId(null)
      setNotice({ ok: false, text: `Nothing in ${warehouse?.code ?? 'goods-in'} matches "${scan.trim()}".` })
    }
    setScan('')
  }

  function parsedQty(): number | null {
    const n = Number(qty)
    if (!Number.isFinite(n) || n <= 0) {
      setNotice({ ok: false, text: 'Enter a quantity above zero.' })
      return null
    }
    return n
  }

  /** `booking` starts a new one; without it the item's unanswered booking is sent again as it was. */
  function book(itemId: string, booking?: Booking) {
    setNotice(null)
    startTransition(async () => {
      let sent = booking ?? store.get(itemId)?.payload
      const outcome = await runKeyedAction({
        store,
        itemId,
        payload: booking,
        newKey: () => crypto.randomUUID(),
        action: (key, payload) => {
          sent = payload
          return send(key, payload)
        },
        onBooked: (payload) => {
          setSelectedId(null)
          if (payload.kind === 'scrap') {
            setScrapOpen(false)
            setReasonId('')
            setNote('')
          }
        },
        refresh,
      })
      setUnresolved(store.list())
      if (outcome.kind === 'done' && sent) {
        const text = sent.kind === 'move' ? `Moved ${sent.qty} × ${sent.sku} to ${sent.toName}` : `Scrapped ${sent.qty} × ${sent.sku}`
        setNotice({ ok: true, text: `${text}${outcome.refreshed ? '' : STALE_LIST_NOTE}` })
      } else if (outcome.kind === 'refused') {
        setNotice({ ok: false, text: outcome.message })
      } else if (outcome.kind === 'no-answer') {
        setNotice({ ok: false, text: 'No answer from the server. Use "Try again" below: it sends the same booking and will not book it twice.' })
      }
    })
  }

  function restock(target: GoodsInTarget) {
    if (!selected || !warehouse) return
    const n = parsedQty()
    if (n === null) return
    book(selected.productId, { kind: 'move', sku: selected.sku, productId: selected.productId, qty: n, warehouseId: warehouse.id, toWarehouseId: target.id, toName: target.name })
  }

  function scrap() {
    if (!selected || !warehouse) return
    const n = parsedQty()
    if (n === null) return
    book(selected.productId, { kind: 'scrap', sku: selected.sku, productId: selected.productId, qty: n, warehouseId: warehouse.id, reasonId, note })
  }

  if (!warehouse) {
    return (
      <div className="space-y-4 max-w-3xl">
        <h1 className="text-2xl font-semibold">Goods in</h1>
        <p className="text-sm text-muted-foreground">
          Choose the goods-in warehouse in <Link href="/settings/inventory" className="underline">Settings → Inventory</Link>.
        </p>
        {problem ? <p className="text-sm text-destructive">{problem}</p> : null}
      </div>
    )
  }

  return (
    <div className="space-y-4 max-w-3xl">
      <div>
        <h1 className="text-2xl font-semibold">Goods in</h1>
        <p className="mt-1 text-sm text-muted-foreground">Sort what is waiting in {warehouse.name} onto its shelf.</p>
      </div>

      <form
        className="space-y-1"
        onSubmit={(e) => {
          e.preventDefault()
          onScan()
        }}
      >
        <Label htmlFor="goods-in-scan" className="text-xs">Scan or type a barcode or SKU</Label>
        <Input
          id="goods-in-scan"
          ref={scanRef}
          autoComplete="off"
          inputMode="text"
          value={scan}
          onChange={(e) => setScan(e.target.value)}
          placeholder="Scan"
        />
      </form>

      {notice ? (
        <p role="status" className={`text-sm ${notice.ok ? 'text-foreground' : 'text-destructive'}`}>{notice.text}</p>
      ) : null}

      {unresolved.map((u) => (
        <Card key={u.itemId} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
          <span>{bookingLabel(u.payload)}: not confirmed. Nothing else can be booked for this item until it is.</span>
          <Button type="button" variant="outline" disabled={pending} onClick={() => book(u.itemId)}>Try again</Button>
        </Card>
      ))}

      <Card className="divide-y p-0">
        {items.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">Nothing is waiting in {warehouse.name}.</p>
        ) : (
          items.map((item) => (
            <button
              key={item.productId}
              type="button"
              onClick={() => select(item)}
              aria-pressed={item.productId === selectedId}
              data-testid={`goods-in-row-${item.sku}`}
              className={`flex w-full items-center justify-between gap-3 px-3 py-3 text-left text-sm ${item.productId === selectedId ? 'bg-muted' : ''}`}
            >
              <span className="min-w-0">
                <ProductIdentity name={item.name} sku={item.sku} />
              </span>
              <span className="shrink-0 text-right">
                <span className="block font-medium">{item.qty}</span>
                {item.available !== item.qty ? <span className="block text-xs text-muted-foreground">{item.available} available</span> : null}
              </span>
            </button>
          ))
        )}
      </Card>

      {selected ? (
        <Card className="space-y-3 p-4">
          <p><ProductIdentity name={selected.name} sku={selected.sku} /></p>
          <div className="max-w-[10rem] space-y-1">
            <Label htmlFor="goods-in-qty" className="text-xs">Quantity</Label>
            <Input id="goods-in-qty" type="number" inputMode="decimal" min="0" step="any" value={qty} onChange={(e) => setQty(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2">
            {targets.map((target) => (
              <Button key={target.id} type="button" disabled={pending || selectedBlocked} onClick={() => restock(target)}>
                {target.type === 'RESTOCK' ? 'Restock' : target.name}
                {target.type === 'RESTOCK' && targets.filter((t) => t.type === 'RESTOCK').length > 1 ? ` (${target.code})` : ''}
              </Button>
            ))}
            <Button type="button" variant="destructive" disabled={pending || selectedBlocked} onClick={() => setScrapOpen((open) => !open)}>Scrap</Button>
          </div>
          {scrapOpen ? (
            <div className="space-y-2 border-t pt-3">
              <div className="space-y-1">
                <Label htmlFor="goods-in-reason" className="text-xs">Reason</Label>
                <Select id="goods-in-reason" value={reasonId} onChange={(e) => setReasonId(e.target.value)}>
                  <option value="">Choose a reason</option>
                  {reasons.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="goods-in-note" className="text-xs">Note (optional)</Label>
                <Input id="goods-in-note" value={note} onChange={(e) => setNote(e.target.value)} />
              </div>
              <Button type="button" variant="destructive" disabled={pending || selectedBlocked} onClick={scrap}>Confirm scrap</Button>
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  )
}
