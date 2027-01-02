import Link from 'next/link'
import { buttonVariants } from '@/components/ui/button-variants'
import { Card } from '@/components/ui/card'
import { ONBOARDING_LATER_LOCATIONS } from '@/lib/domain/onboarding/step-status'

const SETTINGS_LINKS: Array<{ topic: string; label: string; href: string }> = [
  { topic: 'Company details', label: 'Settings > Company', href: '/settings/company' },
  { topic: 'Integrations', ...ONBOARDING_LATER_LOCATIONS.integrations },
  { topic: 'Tax rates', ...ONBOARDING_LATER_LOCATIONS.tax },
  { topic: 'Warehouses', ...ONBOARDING_LATER_LOCATIONS.warehouses },
  { topic: 'Products', ...ONBOARDING_LATER_LOCATIONS.products },
  { topic: 'Opening stock', ...ONBOARDING_LATER_LOCATIONS['opening-stock'] },
]

/** What `/onboarding` shows once the wizard is closed. It changes nothing; every link does its own permission check. */
export function SetupClosed({ complete }: { complete: boolean }) {
  return (
    <div className="mx-auto max-w-2xl">
      <Card className="p-6 space-y-4">
        <h1 className="text-xl font-semibold">{complete ? 'Setup is already complete' : 'This system is already set up'}</h1>
        <p className="text-sm text-muted-foreground">
          {complete
            ? 'The setup wizard runs once. You can change anything it set up on these pages:'
            : 'The setup wizard is for a new installation, and this one already holds data. You can change its setup on these pages:'}
        </p>
        <ul className="space-y-1 text-sm">
          {SETTINGS_LINKS.map((link) => (
            <li key={link.topic}>
              {link.topic}: <Link href={link.href} className="inline-block py-1 underline">{link.label}</Link>
            </li>
          ))}
        </ul>
        <Link href="/dashboard" className={buttonVariants()}>Go to Dashboard</Link>
      </Card>
    </div>
  )
}
