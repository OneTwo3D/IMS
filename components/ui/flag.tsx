/**
 * The flags of the webshop's languages, drawn: emoji flags are not shown on Windows. Decoration only: the language is always named beside it or in the label of what holds it.
 */
const DRAWINGS = {
  en: (
    <>
      <rect width="60" height="40" fill="#012169" />
      <path d="M0 0 60 40M60 0 0 40" stroke="#fff" strokeWidth="8" />
      <path d="M0 0 60 40M60 0 0 40" stroke="#c8102e" strokeWidth="3" />
      <path d="M30 0v40M0 20h60" stroke="#fff" strokeWidth="12" />
      <path d="M30 0v40M0 20h60" stroke="#c8102e" strokeWidth="7" />
    </>
  ),
  de: (
    <>
      <rect width="60" height="40" fill="#000" />
      <rect y="13.3" width="60" height="13.4" fill="#dd0000" />
      <rect y="26.7" width="60" height="13.3" fill="#ffce00" />
    </>
  ),
  fr: (
    <>
      <rect width="60" height="40" fill="#fff" />
      <rect width="20" height="40" fill="#0055a4" />
      <rect x="40" width="20" height="40" fill="#ef4135" />
    </>
  ),
  es: (
    <>
      <rect width="60" height="40" fill="#aa151b" />
      <rect y="10" width="60" height="20" fill="#f1bf00" />
    </>
  ),
} as const

export function Flag({ locale, className = 'h-4 w-6' }: { locale: keyof typeof DRAWINGS; className?: string }) {
  return (
    <svg viewBox="0 0 60 40" aria-hidden="true" focusable="false" data-flag={locale} className={`shrink-0 rounded-[2px] border border-border ${className}`}>
      {DRAWINGS[locale]}
    </svg>
  )
}
