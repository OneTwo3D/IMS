'use client'

import { useCallback, useEffect, useState } from 'react'
import { Loader2, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import {
  createStoreTaxRateMapping,
  deleteStoreTaxRateMapping,
  getStoreTaxRateMappingData,
  repointStoreTaxRateMapping,
  type StoreMappingData,
} from '@/app/actions/tax-store-mapping'

const SELECT_CLASS =
  'flex h-8 w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
const INPUT_CLASS =
  'h-8 rounded-md border border-input bg-transparent px-2 py-1 text-xs shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'

/**
 * Maps a WooCommerce tax-rate id to an EXISTING IMS tax rate. It lists the store's rates (read only) with a dropdown of IMS rates, and lets the operator type a rate id
 * when the store cannot be read. It never creates an IMS tax rate and never writes to WooCommerce.
 */
export function StoreTaxRateMappingCard({ onChanged }: { onChanged?: () => void }) {
  const [data, setData] = useState<StoreMappingData | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [manual, setManual] = useState({ id: '', name: '', ratePct: '', taxRateId: '' })

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await getStoreTaxRateMappingData())
    } catch (e) {
      setMessage({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to load the store tax rates.' })
    } finally {
      setLoading(false)
    }
  }, [])

  // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount: load() raises the loading flag, then sets state only after the awaited fetch
  useEffect(() => { void load() }, [load])

  async function run(key: string, work: () => Promise<{ success: boolean; error?: string }>, okText: string) {
    setBusy(key); setMessage(null)
    try {
      const res = await work()
      if (!res.success) { setMessage({ kind: 'error', text: res.error ?? 'The change was refused.' }); return false }
      setMessage({ kind: 'ok', text: okText })
      await load()
      onChanged?.()
      return true
    } catch (e) {
      setMessage({ kind: 'error', text: e instanceof Error ? e.message : 'The change failed.' })
      return false
    } finally { setBusy(null) }
  }

  async function handleRowChange(row: NonNullable<StoreMappingData>['rows'][number], taxRateId: string) {
    if (!taxRateId) return
    if (row.mapping) {
      await run(`row:${row.externalTaxRateId}`, () => repointStoreTaxRateMapping({ externalTaxRateId: row.externalTaxRateId, taxRateId }), `Store rate ${row.externalTaxRateId} now maps to the chosen IMS rate.`)
    } else {
      await run(`row:${row.externalTaxRateId}`, () => createStoreTaxRateMapping({
        externalTaxRateId: row.externalTaxRateId, externalName: row.name, externalCountry: row.country, externalRatePct: row.ratePct, externalClass: row.taxClass, taxRateId,
      }), `Store rate ${row.externalTaxRateId} mapped.`)
    }
  }

  async function handleRemove(mappingId: string, rateId: string) {
    if (!window.confirm(`Remove the mapping of store tax rate ${rateId}? Orders using it will fall back until it is mapped again.`)) return
    await run(`row:${rateId}`, () => deleteStoreTaxRateMapping({ id: mappingId }), `Mapping of store rate ${rateId} removed.`)
  }

  async function handleManualAdd() {
    const pct = manual.ratePct.trim() === '' ? 0 : Number(manual.ratePct)
    const ok = await run('manual', () => createStoreTaxRateMapping({
      externalTaxRateId: manual.id, externalName: manual.name, externalRatePct: Number.isFinite(pct) ? pct : Number.NaN, taxRateId: manual.taxRateId,
    }), `Store rate ${manual.id.trim()} mapped.`)
    if (ok) setManual({ id: '', name: '', ratePct: '', taxRateId: '' })
  }

  const imsRates = data?.imsRates ?? []

  return (
    <Card className="p-4 space-y-4">
      <div>
        <h3 className="text-sm font-semibold">Store rate mapping</h3>
        <p className="text-xs text-muted-foreground mt-0.5">
          Link each WooCommerce tax rate id to one of your existing IMS tax rates. Nothing is created in IMS and nothing is written to WooCommerce.
          Orders carry the store rate id, so every id your store uses needs a mapping.
        </p>
      </div>

      {message && <p className={`text-xs ${message.kind === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}>{message.text}</p>}
      {data?.storeError && (
        <p className="text-xs text-destructive">
          The store&apos;s tax rates could not be read completely: {data.storeError} You can still change the mappings below or add one by rate id.
        </p>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading store tax rates…</div>
      ) : !data || data.rows.length === 0 ? (
        <p className="text-xs text-muted-foreground italic">No store tax rates or mappings yet. Add one by rate id below.</p>
      ) : (
        <Table className="rounded-md border">
          <TableHeader className="bg-muted/50">
            <TableRow>
              <TableHead className="text-xs">Store rate id</TableHead>
              <TableHead className="text-xs">Store rate</TableHead>
              <TableHead className="text-xs text-right">Rate</TableHead>
              <TableHead className="text-xs">IMS tax rate</TableHead>
              <TableHead className="w-10"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.rows.map((row) => {
              const current = row.mapping?.taxRateId ?? ''
              const currentListed = imsRates.some((r) => r.id === current)
              return (
                <TableRow key={row.externalTaxRateId} className={row.mapping ? undefined : 'bg-amber-50/50'}>
                  <TableCell className="font-mono text-xs">{row.externalTaxRateId}</TableCell>
                  <TableCell className="text-xs">
                    {row.name}
                    {row.country ? <span className="ml-1 text-muted-foreground">({row.country})</span> : null}
                    {row.source === 'mapping-only' && <span className="ml-1.5 text-xs text-muted-foreground">(not in the store list)</span>}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs text-muted-foreground">{row.ratePct.toFixed(2)}%</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <select className={SELECT_CLASS} value={current} onChange={(e) => handleRowChange(row, e.target.value)} disabled={busy != null} aria-label={`IMS tax rate for store rate ${row.externalTaxRateId}`}>
                        <option value="">— Not mapped —</option>
                        {row.mapping && !currentListed && <option value={current}>{row.mapping.taxRateName} (not selectable)</option>}
                        {imsRates.map((r) => (
                          <option key={r.id} value={r.id}>{r.name} ({r.ratePct.toFixed(2)}%){r.countryCode ? ` ${r.countryCode}` : ''}</option>
                        ))}
                      </select>
                      {busy === `row:${row.externalTaxRateId}` && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground shrink-0" />}
                    </div>
                  </TableCell>
                  <TableCell>
                    {row.mapping && (
                      <Button type="button" variant="ghost" size="icon" className="h-7 w-7" disabled={busy != null} onClick={() => handleRemove(row.mapping!.id, row.externalTaxRateId)} aria-label={`Remove mapping of store rate ${row.externalTaxRateId}`}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}

      <div className="space-y-2">
        <p className="text-xs font-medium">Add by rate id</p>
        <div className="flex flex-wrap items-end gap-2">
          <input className={`${INPUT_CLASS} w-24`} placeholder="Rate id" inputMode="numeric" value={manual.id} onChange={(e) => setManual({ ...manual, id: e.target.value })} aria-label="Store tax rate id" />
          <input className={`${INPUT_CLASS} w-56`} placeholder="Store label, e.g. UK VAT 20%" value={manual.name} onChange={(e) => setManual({ ...manual, name: e.target.value })} aria-label="Store tax rate label" />
          <input className={`${INPUT_CLASS} w-20`} placeholder="Rate %" inputMode="decimal" value={manual.ratePct} onChange={(e) => setManual({ ...manual, ratePct: e.target.value })} aria-label="Store tax rate percent" />
          <select className={`${SELECT_CLASS} w-64`} value={manual.taxRateId} onChange={(e) => setManual({ ...manual, taxRateId: e.target.value })} aria-label="IMS tax rate">
            <option value="">— IMS tax rate —</option>
            {imsRates.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.ratePct.toFixed(2)}%)</option>)}
          </select>
          <Button type="button" size="sm" onClick={handleManualAdd} disabled={busy != null || !manual.id.trim() || !manual.name.trim() || !manual.taxRateId}>
            {busy === 'manual' ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Plus className="h-3.5 w-3.5 mr-1" />}
            Add mapping
          </Button>
        </div>
      </div>
    </Card>
  )
}
