'use client'

import { useRouter } from 'next/navigation'
import { Download, Upload, Loader2, Menu } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { CsvImportFlow } from '@/components/ui/csv-import-flow'
import { usePersonalDataExportAllowed } from '@/components/export/personal-data-export-context'
import { PersonalDataDownload } from '@/components/export/personal-data-download'
import { personalDataExportName } from '@/lib/security/personal-data-export'
import type { CsvImportAction } from '@/lib/csv-import'

type Props = {
  exportUrl: string
  templateUrl: string
  importAction?: CsvImportAction
  /** Button text and accessible name; defaults to "CSV". */
  label?: string
  /** The export menu item. A list with a filter set says here that the file is the filtered one. */
  exportLabel?: string
}

export function CsvBar(props: Props) {
  const name = personalDataExportName(props.exportUrl)
  const allowed = usePersonalDataExportAllowed(name)
  const plainExport = () => window.location.assign(props.exportUrl)
  if (!name) return <CsvBarMenu {...props} onExport={plainExport} />
  if (!allowed) return <CsvBarMenu {...props} />
  return (
    <PersonalDataDownload url={props.exportUrl}>
      {({ start }) => <CsvBarMenu {...props} onExport={start} />}
    </PersonalDataDownload>
  )
}

/** Without `onExport` the menu offers no export: the role may not take this file. */
function CsvBarMenu({ templateUrl, importAction, label = 'CSV', exportLabel = 'Export CSV', onExport }: Props & { onExport?: () => void }) {
  const router = useRouter()

  return (
    <CsvImportFlow action={importAction} onDone={() => router.refresh()}>
      {({ busy, openFilePicker }) => (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="outline" size="sm" className="h-8" aria-label={`${label} actions`} />}
          >
            <Menu className="h-4 w-4" />
            {label}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuItem onClick={() => window.location.assign(templateUrl)}>
              <Download className="mr-2 h-4 w-4" />
              Template
            </DropdownMenuItem>
            {onExport && (
              <DropdownMenuItem onClick={onExport}>
                <Download className="mr-2 h-4 w-4" />
                {exportLabel}
              </DropdownMenuItem>
            )}
            {importAction && (
              <DropdownMenuItem onClick={openFilePicker} disabled={busy}>
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
                Import CSV
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </CsvImportFlow>
  )
}
