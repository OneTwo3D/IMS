'use client'

import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { searchOrderFormCustomers, type OrderFormCustomer } from '@/app/actions/customers'
import { formatCountryDisplay } from '@/lib/countries'
import { cn } from '@/lib/utils'

export const CUSTOMER_SEARCH_DEBOUNCE_MS = 250

/** The second line of a result: what tells two customers of the same name apart. */
export function customerDetailLine(c: OrderFormCustomer): string {
  const address = c.billingAddress ?? c.shippingAddress
  const place = [address?.line1, address?.city, address?.postcode, address?.country && formatCountryDisplay(address.country)].filter(Boolean).join(', ')
  return [c.email ?? 'No email', place || 'No address', `${c.orderCount} order${c.orderCount === 1 ? '' : 's'}`].join(' · ')
}

type Props = {
  id: string
  /** The text of the chosen customer; empty when none is chosen. */
  selectedLabel: string
  /** Whether there is a choice to clear. */
  clearable: boolean
  onSelect: (customer: OrderFormCustomer | null) => void
}

/** A searchable customer box (ARIA combobox): the search runs on the server, debounced and capped. */
export function CustomerCombobox({ id, selectedLabel, clearable, onSelect }: Props) {
  const listId = `${id}-listbox`
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [answer, setAnswer] = useState<{ query: string; results: OrderFormCustomer[]; failed: boolean } | null>(null)

  useEffect(() => {
    if (!open) return
    let stale = false
    const timer = setTimeout(() => {
      searchOrderFormCustomers(query)
        .then((results) => { if (!stale) { setAnswer({ query, results, failed: false }); setActive(0) } })
        .catch(() => { if (!stale) setAnswer({ query, results: [], failed: true }) })
    }, CUSTOMER_SEARCH_DEBOUNCE_MS)
    return () => { stale = true; clearTimeout(timer) }
  }, [open, query])

  // Results count only while they answer the text in the box.
  const current = answer?.query === query ? answer : null
  const results = current?.results ?? []
  const option = open ? results[active] : undefined

  function close() {
    setOpen(false)
    setQuery('')
    setAnswer(null)
    setActive(0)
  }

  function choose(customer: OrderFormCustomer) {
    close()
    onSelect(customer)
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((i) => (results.length ? (i + step + results.length) % results.length : 0))
    } else if (event.key === 'Enter' && open) {
      event.preventDefault()
      if (option) choose(option)
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  return (
    <div className="relative flex-1 min-w-0">
      <input
        id={id}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={option ? `${listId}-${option.id}` : undefined}
        autoComplete="off"
        value={open ? query : selectedLabel}
        placeholder={open && selectedLabel ? selectedLabel : 'Search name, company, email or postcode'}
        onClick={() => setOpen(true)}
        onChange={(event) => { setQuery(event.target.value); setOpen(true) }}
        onKeyDown={onKeyDown}
        onBlur={close}
        className="h-9 w-full rounded-md border border-input bg-background pl-3 pr-9 text-sm"
      />
      {clearable && (
        <button
          type="button"
          aria-label="Clear customer"
          className="absolute right-1 top-1 inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={() => { close(); onSelect(null) }}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
      {open && (
        <div className="absolute z-30 mt-1 max-h-72 w-full min-w-64 overflow-auto rounded-md border bg-popover p-1 text-sm shadow-md">
          <ul id={listId} role="listbox" aria-label="Customers">
            {results.map((customer, index) => (
              <li
                key={customer.id}
                id={`${listId}-${customer.id}`}
                role="option"
                aria-selected={index === active}
                className={cn('cursor-pointer rounded-sm px-2 py-1.5 break-words', index === active && 'bg-muted')}
                // The input keeps the focus, so its blur does not close the list before the click lands.
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => choose(customer)}
                // The keyboard is handled on the input, which keeps the focus; this is for a reader that moves onto the option.
                onKeyDown={(event) => { if (event.key === 'Enter') choose(customer) }}
              >
                <span className="block font-medium">{customer.fullName}{customer.company ? ` (${customer.company})` : ''}</span>
                <span className="block text-xs text-muted-foreground">{customerDetailLine(customer)}</span>
              </li>
            ))}
          </ul>
          <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
            {!current ? 'Searching…' : current.failed ? 'The search failed. Type again to retry.' : results.length === 0 ? 'No matching customer' : `${results.length} shown. Type to narrow the list.`}
          </p>
        </div>
      )}
    </div>
  )
}
