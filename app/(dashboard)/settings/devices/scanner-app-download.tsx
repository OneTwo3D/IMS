import { buttonVariants } from '@/components/ui/button-variants'
import type { ScannerAppDownload as ScannerApp } from '@/lib/mobile/app-download'

export function ScannerAppDownload({ app }: { app: ScannerApp | null }) {
  return (
    <section className="space-y-2 rounded-lg border p-4">
      <h2 className="text-lg font-medium">Scanner app</h2>
      {app ? (
        <>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span>Version {app.version} ({(app.size / (1024 * 1024)).toFixed(1)} MB)</span>
            {/* A plain anchor: next/link would prefetch the file. */}
            <a href="/api/scanner-app" className={buttonVariants({ variant: 'outline', size: 'sm' })}>Download</a>
          </div>
          <p className="text-sm text-muted-foreground">
            Open this page in the scanner&apos;s browser and sign in, or download the file here and copy it to the scanner by USB.
          </p>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">No scanner app has been uploaded to this server yet.</p>
      )}
    </section>
  )
}
