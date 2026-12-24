'use client'

import Link from 'next/link'
import { useState, useTransition } from 'react'

import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { ComparisonOrderView, ComparisonRowView, ComparisonSummaryView, ShopSettingsCheck } from '@/lib/domain/cart/comparison/report'

import { STEP_NAMES, money, traceText } from '../cart-quote/quote-texts'
import { blockerText, causeText, differenceText, kindText, markText, partText, rateText, regionText, skipText, statusText } from './comparison-texts'

const PAGE = '/sales/cart-comparison'
/** A day written `2026-12-24`, in words. */
const dayText = (day: string) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`))
const amount = (value: string | null, currency: string | null) => (value === null || currency === null ? value ?? 'not known' : money(value, currency))

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card className="min-w-0 space-y-2 p-4 text-sm">
      <h2 className="text-base font-semibold">{title}</h2>
      {children}
    </Card>
  )
}

function Rows({ head, rows }: { head: string[]; rows: { key: string; cells: React.ReactNode[] }[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>{head.map((label) => <TableHead key={label}>{label}</TableHead>)}</TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => <TableRow key={row.key}>{row.cells.map((cell, index) => <TableCell key={head[index]}>{cell}</TableCell>)}</TableRow>)}
      </TableBody>
    </Table>
  )
}

function Gate({ summary }: { summary: ComparisonSummaryView }) {
  const { gate, regions } = summary
  const failed = new Map(regions.map((region) => [region.region, region.failed]))
  return (
    <Section title={gate.ready ? 'Ready' : 'Not ready'}>
      {gate.ready && <p>Every condition of the count is met. This is information only: it switches nothing on.</p>}
      {gate.blockers.length > 0 && <ul className="list-disc pl-5">{gate.blockers.map((blocker) => <li key={blocker}>{blockerText(blocker)}</li>)}</ul>}
      <p>Days in a row without a failure: {gate.cleanDays} of 30. Last failure: {gate.lastFailureDay ? dayText(gate.lastFailureDay) : 'none'}.</p>
      <Rows
        head={['Region', 'Live orders', 'Replayed orders', 'Needed', 'State', 'Failed']}
        rows={Object.entries(gate.counts).map(([region, count]) => ({
          key: region,
          cells: [regionText(region), count.live, count.replay, count.needed, count.needed === 0 ? 'Not counted' : count.met ? 'Met' : 'Not yet', failed.get(region) ?? 0],
        }))}
      />
      <p>Waiting more than two days to be compared: {gate.uncomparedOlderThanTwoDays ?? 'not known'}</p>
      <p>Given up: {gate.gaveUp} (new orders that could not be compared; they do not block).</p>
      <p>Trade account orders: {gate.tradeAccount.compared} compared, {gate.tradeAccount.failed} failed. They are not counted.</p>
    </Section>
  )
}

function Failing({ summary }: { summary: ComparisonSummaryView }) {
  return (
    <Section title="Failing orders">
      {summary.failing.length === 0 ? <p>None in these days.</p> : (
        <Rows
          head={['Order', 'Kind', 'Region', 'Cause', 'Currency', 'Day']}
          rows={summary.failing.map((order) => ({
            key: `${order.salesOrderId}/${order.kind}`,
            cells: [
              <Link key="order" className="underline" href={`${PAGE}?order=${encodeURIComponent(order.salesOrderId)}`}>{order.orderNumber}</Link>,
              `${kindText(order.kind)}${order.tradeAccount ? ', trade account' : ''}`,
              order.region ? regionText(order.region) : 'not known', order.cause ? causeText(order.cause) : 'not known', order.currency ?? 'not known', dayText(order.day),
            ],
          }))}
        />
      )}
      {summary.failingTotal > summary.failing.length && <p>There are more failing orders than the ones listed: {summary.failingTotal} in all.</p>}
    </Section>
  )
}

export function ShopSettingsResult({ check }: { check: ShopSettingsCheck }) {
  const { surcharges, freeShipping } = check
  return (
    <div className="space-y-2">
      <p>Surcharges: {surcharges.ok ? "the IMS setting beside Aelia's markup in the shop now." : 'could not be read'}</p>
      {surcharges.ok && (
        <Rows
          head={['Currency', 'IMS setting', 'Aelia markup', 'State']}
          rows={surcharges.rows.map((row) => ({ key: row.currency, cells: [row.currency, row.setting ?? 'none', row.aelia ?? 'none', row.differs ? 'Differs' : 'Same'] }))}
        />
      )}
      <p>
        Free shipping methods: {!freeShipping.ok ? 'could not be read' : freeShipping.differences.length === 0 ? "no difference in the shop's enabled methods." : 'these differ.'}
      </p>
      {freeShipping.ok && (
        <>
          {freeShipping.differences.length > 0 && (
            <ul className="list-disc pl-5">{freeShipping.differences.map(({ id, what }) => <li key={id}>Method {id}: {differenceText(what)}</li>)}</ul>
          )}
          <p className="text-muted-foreground">Methods that are only in the IMS setting are not listed.</p>
        </>
      )}
    </div>
  )
}

/** What the action threw is dropped: nothing of the shop's error reaches the page. */
export async function askShop(action: () => Promise<ShopSettingsCheck>): Promise<{ check: ShopSettingsCheck | null; failed: boolean }> {
  try {
    return { check: await action(), failed: false }
  } catch {
    return { check: null, failed: true }
  }
}

export function ShopSettingsButton({ action }: { action: () => Promise<ShopSettingsCheck> }) {
  const [pending, startTransition] = useTransition()
  const [answer, setAnswer] = useState<{ check: ShopSettingsCheck | null; failed: boolean }>({ check: null, failed: false })
  return (
    <Section title="Shop settings now">
      <p className="text-muted-foreground">The shop is read only when the button is pressed. Nothing is changed.</p>
      <Button type="button" variant="outline" disabled={pending} onClick={() => startTransition(async () => setAnswer(await askShop(action)))}>
        Check the shop settings now
      </Button>
      <div aria-live="polite">
        {pending && <p>Reading the shop.</p>}
        {!pending && answer.failed && <p>The shop settings could not be read.</p>}
        {!pending && answer.check && <ShopSettingsResult check={answer.check} />}
      </div>
    </Section>
  )
}

export function ComparisonSummary({ summary }: { summary: ComparisonSummaryView }) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">Orders from {dayText(summary.from)} to {dayText(summary.to)}, London days.</p>
      <Gate summary={summary} />
      <Section title="Match rate, last 30 days">
        <p>New orders (live) {rateText(summary.matchRate.live)}</p>
        <p>Replayed orders {rateText(summary.matchRate.replay)}</p>
        <p className="text-muted-foreground">Passed orders count as matching. Trade account orders and orders that were not compared are left out.</p>
      </Section>
      <Section title="Differences by cause">
        {summary.causes.length === 0 ? <p>None in these days.</p> : (
          <Rows
            head={['Cause', 'Counts as', 'Live orders', 'Replayed orders']}
            rows={summary.causes.map((cause) => ({ key: cause.cause, cells: [causeText(cause.cause), cause.failing ? 'Failure' : 'Pass', cause.live, cause.replay] }))}
          />
        )}
      </Section>
      <Failing summary={summary} />
      <Section title="Currencies and prices">
        {summary.fxRateDiffers > 0 && (
          <p>{summary.fxRateDiffers} {summary.fxRateDiffers === 1 ? 'order was' : 'orders were'} compared with another exchange rate in the IMS than the one the order holds. The comparison used the order&apos;s rate.</p>
        )}
        {summary.surchargeUsed.length === 0 ? <p>No surcharge has been used on a new order in another currency in these days.</p> : (
          <Rows
            head={['Currency', 'Surcharge used', 'State']}
            rows={summary.surchargeUsed.map((row) => ({
              key: row.currency,
              cells: [row.currency, row.percent === null ? 'none' : `${row.percent}%`, row.differs ? "Not Aelia's markup" : "The same as Aelia's markup"],
            }))}
          />
        )}
        <p>{summary.gate.fixedCurrencyPrice} {summary.gate.fixedCurrencyPrice === 1 ? 'order differs' : 'orders differ'} because of a fixed price in another currency.</p>
        {summary.fixedPriceProducts.length > 0 && (
          <>
            <p>Products of those orders:</p>
            <ul className="list-disc pl-5">{summary.fixedPriceProducts.map((product) => <li key={product.sku}>{product.sku} {product.name}</li>)}</ul>
          </>
        )}
      </Section>
    </div>
  )
}

function OrderRow({ row }: { row: ComparisonRowView }) {
  const steps = [...new Set(row.trace.map((entry) => entry.step))].sort((a, b) => (a ?? 99) - (b ?? 99))
  return (
    <Section title={`${kindText(row.kind)}: ${statusText(row.status)}`}>
      {row.cause && <p>{causeText(row.cause)}</p>}
      {row.skipReason && <p>{skipText(row.skipReason)}</p>}
      <p>
        Ordered {dayText(row.orderDay)}, compared {dayText(row.comparedDay)}, engine version {row.engineVersion}. Region: {row.region ? regionText(row.region) : 'not known'}. Currency: {row.currency ?? 'not known'}.
      </p>
      {row.tradeAccount && <p>Trade account: not counted.</p>}
      {row.marks.length > 0 && <ul className="list-disc pl-5">{row.marks.map((mark) => <li key={mark}>{markText(mark)}</li>)}</ul>}
      {row.fxRateDiffers && (
        <p className="font-semibold">The IMS holds another exchange rate than the order: the order has {row.recordedFxRate ?? 'none'}, the IMS {row.imsFxRate ?? 'none'}. The comparison used the order&apos;s rate.</p>
      )}
      {row.surchargePercent !== null && <p>Surcharge used: {row.surchargePercent}%.{row.surchargeDiffers ? " The IMS setting was not Aelia's markup." : ''}</p>}
      {(row.wooScheme || row.imsScheme) && <p>VAT treatment: WooCommerce {row.wooScheme ?? 'not known'}, IMS {row.imsScheme ?? 'not known'}.</p>}
      {row.parts.length > 0 && (
        <Rows
          head={['Part', 'WooCommerce', 'IMS', 'Difference']}
          rows={row.parts.map((part) => ({
            key: part.part,
            cells: [partText(part.part), amount(part.woo, row.currency), amount(part.ims, row.currency), amount(part.diff, row.currency)],
          }))}
        />
      )}
      {steps.length > 0 && (
        <details>
          <summary className="cursor-pointer font-semibold">How the IMS worked it out</summary>
          {steps.map((step) => (
            <div key={step ?? 'none'} className="mt-2">
              <h3 className="font-semibold">{step !== null && Object.hasOwn(STEP_NAMES, step) ? STEP_NAMES[step as keyof typeof STEP_NAMES] : 'Other'}</h3>
              <ul className="list-disc pl-5">
                {row.trace.filter((entry) => entry.step === step).map((entry, index) => (
                  <li key={index} className="break-words">
                    {traceText(entry.code)}
                    {Object.keys(entry.detail).length > 0 && (
                      <span className="text-muted-foreground"> ({Object.entries(entry.detail).map(([key, value]) => `${key}: ${value}`).join(', ')})</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      )}
    </Section>
  )
}

export function ComparisonOrder({ order }: { order: ComparisonOrderView }) {
  return (
    <div className="space-y-4">
      <p className="flex flex-wrap gap-4 text-sm">
        <Link className="underline" href={PAGE}>Back to the report</Link>
        <Link className="underline" href={`/sales/${encodeURIComponent(order.salesOrderId)}`}>Sales order {order.orderNumber}</Link>
      </p>
      {order.rows.map((row) => <OrderRow key={row.kind} row={row} />)}
    </div>
  )
}
