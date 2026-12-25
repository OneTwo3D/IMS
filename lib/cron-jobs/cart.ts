import { registerCronJobs } from '@/lib/cron-registry'

registerCronJobs([
  {
    slug: 'cart-comparison',
    settingKey: 'cart_comparison',
    module: 'cart',
    moduleLabel: 'Cart engine',
    label: 'Cart comparison',
    description: 'Prices new WooCommerce orders with the cart engine and records how its amounts differ. Needs the cart engine and the comparison switched on.',
    defaultSchedule: '17 * * * *',
    defaultEnabled: false,
  },
  {
    slug: 'cart-expiry',
    settingKey: 'cart_expiry',
    module: 'cart',
    moduleLabel: 'Cart engine',
    label: 'Basket expiry',
    description: 'Expires old webshop baskets, removes their contact details and addresses, and deletes them 30 days later. Needs the cart engine switched on.',
    defaultSchedule: '23 3 * * *',
    defaultEnabled: false,
  },
])
