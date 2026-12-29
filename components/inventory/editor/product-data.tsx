'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Tabs } from '@base-ui/react/tabs'

import { Box, REVEAL } from './box'

export type DataTab = { id: string; label: string; content: ReactNode; notes?: readonly string[] }

/** Whether the screen is too narrow for the tabs at the side: false on the server and the first render. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const query = window.matchMedia('(max-width: 639px)')
    const read = () => setNarrow(query.matches)
    read()
    query.addEventListener('change', read)
    return () => query.removeEventListener('change', read)
  }, [])
  return narrow
}

/** "Product data": its tabs at the left side (above on a narrow screen); arrow keys move between them. Every panel stays in the document. */
export function ProductData({ tabs }: { tabs: DataTab[] }) {
  const [tab, setTab] = useState(tabs[0]!.id)
  const narrow = useNarrow()
  const root = useRef<HTMLDivElement>(null)
  // A jump to a field opens the tab it is in.
  useEffect(() => {
    const element = root.current
    if (!element) return
    const show = (event: Event) => {
      const panel = (event.target as Element).closest('[data-data-panel]')
      if (panel) setTab(panel.getAttribute('data-data-panel')!)
    }
    element.addEventListener(REVEAL, show)
    return () => element.removeEventListener(REVEAL, show)
  }, [])
  return (
    <Box id="data" title="Product data" notes={tabs.flatMap((each) => each.notes?.map((note) => `${each.label}: ${note}`) ?? [])}>
      <div ref={root}>
        <Tabs.Root value={tab} onValueChange={(value) => setTab(String(value))} orientation={narrow ? 'horizontal' : 'vertical'} className="gap-4 sm:grid sm:grid-cols-[12rem_minmax(0,1fr)]">
          <Tabs.List aria-label="Product data" activateOnFocus className="mb-3 flex flex-wrap gap-1 sm:mb-0 sm:flex-col">
            {tabs.map((each) => (
              <Tabs.Tab key={each.id} value={each.id} className="min-h-9 rounded-md border border-transparent px-3 py-1 text-left text-sm aria-selected:border-border aria-selected:bg-muted aria-selected:font-semibold">
                {each.label}
                {each.notes && each.notes.length > 0 ? <span className="block text-xs font-normal text-warning-ink">{each.notes.join(', ')}</span> : null}
              </Tabs.Tab>
            ))}
          </Tabs.List>
          {tabs.map((each) => (
            <Tabs.Panel key={each.id} value={each.id} keepMounted data-data-panel={each.id} className="min-w-0">
              {each.content}
            </Tabs.Panel>
          ))}
        </Tabs.Root>
      </div>
    </Box>
  )
}
