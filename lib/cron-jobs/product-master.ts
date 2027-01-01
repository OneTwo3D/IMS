import { registerCronJobs } from '@/lib/cron-registry'

registerCronJobs([
  {
    slug: 'product-translate',
    settingKey: 'product_translate',
    module: 'product-master',
    moduleLabel: 'Product editor',
    label: 'Product translations',
    description: 'Drafts missing and out-of-date German, French and Spanish product texts for a person to review. Needs the product editor and translation switched on, and IMS as the master of translations.',
    defaultSchedule: '41 * * * *',
    defaultEnabled: false,
  },
])
