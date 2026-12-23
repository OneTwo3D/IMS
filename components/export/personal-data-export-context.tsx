'use client'

import { createContext, useContext } from 'react'

const PersonalDataExportContext = createContext(false)

/** Set once by the dashboard layout from the signed-in role. Without a provider the personal-data export buttons stay hidden. */
export function PersonalDataExportProvider({ allowed, children }: { allowed: boolean; children: React.ReactNode }) {
  return <PersonalDataExportContext.Provider value={allowed}>{children}</PersonalDataExportContext.Provider>
}

export function usePersonalDataExportAllowed(): boolean {
  return useContext(PersonalDataExportContext)
}
