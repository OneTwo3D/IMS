'use client'

import Link from 'next/link'
import type { ComponentProps } from 'react'
import { BOM_UNSAVED_MESSAGE } from '@/lib/inventory/product-page-mode'

/**
 * Link that leaves the product edit form. When the Bill of Materials editor on the
 * page holds unsaved changes (it marks itself with data-bom-dirty), asks first.
 */
export function LeaveEditLink({ onClick, ...props }: ComponentProps<typeof Link>) {
  return (
    <Link
      {...props}
      onClick={(e) => {
        if (document.querySelector('[data-bom-dirty="true"]') && !window.confirm(BOM_UNSAVED_MESSAGE)) {
          e.preventDefault()
          return
        }
        onClick?.(e)
      }}
    />
  )
}
