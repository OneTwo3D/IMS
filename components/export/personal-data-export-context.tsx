'use client'

import { createContext, useContext } from 'react'
import { mayDownloadPersonalDataExport } from '@/lib/security/personal-data-export'

const PersonalDataExportContext = createContext<string | null>(null)

/** Set once by the dashboard layout with the signed-in role. Without a provider the personal-data export buttons stay hidden. */
export function PersonalDataExportProvider({ role, children }: { role: string; children: React.ReactNode }) {
  return <PersonalDataExportContext.Provider value={role}>{children}</PersonalDataExportContext.Provider>
}

/** Whether the button for the named personal-data export is shown: the same rule the export route applies. */
export function usePersonalDataExportAllowed(name: string | null): boolean {
  const role = useContext(PersonalDataExportContext)
  return name !== null && mayDownloadPersonalDataExport(role, name)
}
