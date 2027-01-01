'use client'

import { useActionState, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import type { ProductFormState } from '@/app/actions/products'
import { COUNTRY_LIST, defaultCountryOfOriginLabel, toIsoCountryCode } from '@/lib/countries'
import { fieldErrorText, focusFirstInvalid } from '@/lib/forms/field-errors'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { stockTrackingChange, type StockTrackingChange } from '@/lib/products/stock-tracking-change'
import { effectiveStatus } from '@/lib/products/effective-status'
import { statusSpec } from '@/lib/ui/status'
import { GIFT_CARD_ANSWER_LABELS, giftCardAnswerOf, type GiftCardAnswer } from '@/lib/products/gift-card-answer'

type VariableProduct = { id: string; sku: string; name: string }
type ProductCategoryOption = { id: string; name: string; parentId: string | null; path: string }
type SupplierOption = { id: string; name: string }

type Props = {
  action: (prev: ProductFormState, formData: FormData) => Promise<ProductFormState>
  variableProducts: VariableProduct[]
  productCategories?: ProductCategoryOption[]
  supplierOptions?: SupplierOption[]
  defaultValues?: {
    sku?: string
    name?: string
    categoryName?: string | null
    description?: string
    type?: string
    parentId?: string
    preferredSupplierId?: string | null
    preferredSupplierLocked?: boolean
    barcode?: string
    mpn?: string
    hsCode?: string
    countryOfOrigin?: string
    customsDescription?: string
    weight?: string
    imageUrl?: string | null
    widthCm?: string | null
    heightCm?: string | null
    depthCm?: string | null
    salesPriceBase?: string
    salePriceBase?: string
    salesPriceTaxInclusive?: boolean
    taxCategory?: 'STANDARD' | 'REDUCED' | 'SECOND_REDUCED' | 'ZERO' | 'EXEMPT'
    stockUnit?: string
    oversellAllowed?: boolean
    webshopPreorder?: boolean
    soldFree?: boolean
    giftCard?: boolean | null
    active?: boolean
    lifecycleStatus?: 'DRAFT' | 'ACTIVE' | 'EOL' | 'ARCHIVED' | 'COMPONENT'
    leadTimeDays?: number | null
    observedLeadTimeDays?: number | null
  }
  /** Set when the parent is not Active: the field below holds the variation's own status, which the parent's may override. */
  statusOverride?: { parentSku: string; parentStatus: 'DRAFT' | 'EOL' | 'ARCHIVED' | 'COMPONENT' }
  stockUnitOptions?: string[]
  onClose?: () => void
  title?: string
  inline?: boolean
  /** The role holds inventory.prices. The server checks it again on save. */
  canEditPrices?: boolean
}

const PRODUCT_TYPES = [
  { value: 'SIMPLE', label: 'Simple' },
  { value: 'VARIABLE', label: 'Variable (parent)' },
  { value: 'VARIANT', label: 'Variant (child)' },
  { value: 'KIT', label: 'Kit / Bundle (virtual)' },
  { value: 'BOM', label: 'Bill of Materials (manufactured)' },
  { value: 'NON_INVENTORY', label: 'Non-Inventory (service / fee)' },
]

const statusName = (status: string) => statusSpec('productLifecycle', status).label

const CHILD_PRODUCT_TYPES = new Set(['VARIANT', 'KIT', 'BOM'])
const CATEGORY_DIACRITICS = /\p{Diacritic}/gu

function normalizeCategoryOption(value: string) {
  return value
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .normalize('NFKD')
    .replace(CATEGORY_DIACRITICS, '')
    .toLocaleLowerCase('en-US')
}

export function ProductForm({ action, variableProducts, productCategories, supplierOptions, defaultValues, stockUnitOptions, onClose, title, inline, canEditPrices = true, statusOverride }: Props) {
  const baseCurrency = useBaseCurrency()
  const [state, formAction, isPending] = useActionState(action, {})

  // Inline mode (the product detail page) renders Save in the page header, on the
  // same row as the product name, via a portal into a slot the page provides.
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- resolving an externally-rendered portal target requires a post-mount DOM read
    if (inline) setHeaderSlot(document.getElementById('product-detail-actions'))
  }, [inline])

  // All fields are controlled so values survive a failed server-action submission
  const [fields, setFields] = useState({
    sku:                  defaultValues?.sku                  ?? '',
    name:                 defaultValues?.name                 ?? '',
    categoryName:         defaultValues?.categoryName         ?? '',
    description:          defaultValues?.description          ?? '',
    type:                 defaultValues?.type                 ?? 'SIMPLE',
    parentId:             defaultValues?.parentId             ?? '',
    preferredSupplierId:  defaultValues?.preferredSupplierId  ?? '',
    preferredSupplierLocked: defaultValues?.preferredSupplierLocked ?? false,
    barcode:              defaultValues?.barcode              ?? '',
    mpn:                  defaultValues?.mpn                  ?? '',
    hsCode:               defaultValues?.hsCode               ?? '',
    // bhdm.7: canonicalise a recognised stored origin (lowercase 'ad' -> 'AD'); PRESERVE a nonblank
    // unrecognised value ('EU') verbatim rather than blanking it — an unrelated edit must not silently erase an
    // invalid origin and clear its discrepancy. The rendered sentinel option + server-schema rejection force the
    // operator to pick a valid country before saving.
    countryOfOrigin:      toIsoCountryCode(defaultValues?.countryOfOrigin) ?? (defaultValues?.countryOfOrigin?.trim() || ''),
    customsDescription:   defaultValues?.customsDescription   ?? '',
    weight:               defaultValues?.weight               ?? '',
    salesPriceBase:        defaultValues?.salesPriceBase        ?? '',
    salePriceBase:         defaultValues?.salePriceBase         ?? '',
    salesPriceTaxInclusive: defaultValues?.salesPriceTaxInclusive ?? false,
    taxCategory:          defaultValues?.taxCategory          ?? 'STANDARD',
    stockUnit:            defaultValues?.stockUnit            ?? 'pcs',
    oversellAllowed:      defaultValues?.oversellAllowed      ?? true,
    webshopPreorder:      defaultValues?.webshopPreorder      ?? false,
    soldFree:             defaultValues?.soldFree             ?? false,
    imageUrl:             defaultValues?.imageUrl             ?? '',
    widthCm:              defaultValues?.widthCm              ?? '',
    heightCm:             defaultValues?.heightCm             ?? '',
    depthCm:              defaultValues?.depthCm              ?? '',
    lifecycleStatus:      defaultValues?.lifecycleStatus      ?? (defaultValues?.active === false ? 'ARCHIVED' : 'ACTIVE'),
    leadTimeDays:         defaultValues?.leadTimeDays != null ? String(defaultValues.leadTimeDays) : '',
  })
  // The gift card answer is saved only once it has been changed here, so saving something else never undoes a mark an order set meanwhile.
  // Not answered is offered only while nothing is stored: an answer can be changed, not withdrawn.
  const storedGiftCard = giftCardAnswerOf(defaultValues?.giftCard)
  const [giftCard, setGiftCard] = useState<{ answer: GiftCardAnswer; touched: boolean }>({ answer: storedGiftCard, touched: false })
  const giftCardOptions: GiftCardAnswer[] = storedGiftCard === '' || giftCard.answer === '' ? ['', 'yes', 'no'] : ['yes', 'no']


  // A field's server error clears as soon as the user edits that field; a new
  // submit result (new `state`) resets the dismissals.
  const [dismissed, setDismissed] = useState<{ state: typeof state; keys: ReadonlySet<string> }>({ state, keys: new Set() })
  const dismissedKeys = dismissed.state === state ? dismissed.keys : new Set<string>()
  if (dismissed.state !== state) setDismissed({ state, keys: new Set() })

  function set<K extends keyof typeof fields>(key: K, value: (typeof fields)[K]) {
    setFields((prev) => ({ ...prev, [key]: value }))
    if (key in (state.errors ?? {})) {
      setDismissed((prev) => ({ state: prev.state, keys: new Set([...(prev.state === state ? prev.keys : []), key as string]) }))
    }
  }

  // Saving an existing product with stock tracking switched on or off asks first.
  // The question goes by the type the browser is about to post, not by React state.
  const [confirmingType, setConfirmingType] = useState(false)
  const [trackingChange, setTrackingChange] = useState<StockTrackingChange | null>(null)
  const typeConfirmed = useRef(false)

  const formRef = useRef<HTMLFormElement>(null)

  function confirmBeforeSave(event: React.FormEvent<HTMLFormElement>) {
    const confirmed = typeConfirmed.current
    typeConfirmed.current = false
    const change = stockTrackingChange(defaultValues?.type, String(new FormData(event.currentTarget).get('type') ?? ''))
    if (!change || confirmed) return
    event.preventDefault()
    setTrackingChange(change)
    setConfirmingType(true)
  }

  // React resets the form after every form action, refused ones included. That puts each select back to its
  // first option while `fields` keeps the real value, so the next save would post a type or status nobody chose.
  // A native listener is needed: React does not call its own onReset handler for this reset.
  // A ref callback, not an effect: the New Product dialog mounts the form after this component's first effects ran.
  const attachForm = useCallback((form: HTMLFormElement | null) => {
    formRef.current = form
    if (!form) return
    const keepFieldValues = (event: Event) => event.preventDefault()
    form.addEventListener('reset', keepFieldValues)
    return () => {
      form.removeEventListener('reset', keepFieldValues)
      formRef.current = null
    }
  }, [])

  const messageRef = useRef<HTMLParagraphElement>(null)
  // After a failed submit, bring the first invalid field (or the form-level
  // message) into view and focus it.
  useEffect(() => {
    if (!state.errors && !state.message) return
    if (!focusFirstInvalid(formRef.current)) messageRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [state])

  const fe = (key: string, label: string) => fieldErrorText(state.errors, key, label, dismissedKeys)
  const e = {
    sku: fe('sku', 'SKU'),
    type: fe('type', 'Type'),
    name: fe('name', 'Name'),
    categoryName: fe('categoryName', 'Category'),
    preferredSupplierId: fe('preferredSupplierId', 'Preferred supplier'),
    parentId: fe('parentId', 'Parent product'),
    barcode: fe('barcode', 'Barcode'),
    mpn: fe('mpn', 'MPN'),
  }
  const cleanedCategoryPath = fields.categoryName
    .split('>')
    .map((segment) => segment.trim().replace(/\s+/g, ' '))
    .filter((segment) => segment.length > 0)
    .join(' > ')
  const categoryMatchesExisting = cleanedCategoryPath.length > 0
    && (productCategories ?? []).some((category) => normalizeCategoryOption(category.path) === normalizeCategoryOption(cleanedCategoryPath))
  const willCreateCategory = cleanedCategoryPath.length > 0 && !categoryMatchesExisting

  // The price the webshop would sell at (the sale price where it is below the list price), and whether it comes to 0.
  const list = fields.salesPriceBase === '' ? null : Number(fields.salesPriceBase)
  const sale = fields.salePriceBase === '' ? null : Number(fields.salePriceBase)
  const selling = list === null ? null : sale !== null && sale < list ? sale : list
  const unmarkedZero = !fields.soldFree && selling !== null && selling >= 0 && selling.toFixed(2) === '0.00'

  const formContent = (
    <form ref={attachForm} id="product-detail-form" action={formAction} onSubmit={confirmBeforeSave} className="space-y-6">
      {inline && headerSlot && createPortal(
        <Button type="submit" form="product-detail-form" disabled={isPending}>
          {isPending ? 'Saving…' : 'Save Product'}
        </Button>,
        headerSlot,
      )}
      {state.message && (
        <p ref={messageRef} role="alert" className="text-sm text-destructive">{state.message}</p>
      )}

      <input
        type="hidden"
        name="active"
        value={fields.lifecycleStatus === 'ARCHIVED' ? 'false' : 'true'}
      />

      <div className="space-y-1.5">
        <Label htmlFor="lifecycleStatus">Status</Label>
        <Select
          id="lifecycleStatus"
          name="lifecycleStatus"
          value={fields.lifecycleStatus}
          onChange={(ev) => set('lifecycleStatus', ev.target.value as typeof fields.lifecycleStatus)}
        >
          <option value="ACTIVE">Active</option>
          <option value="DRAFT">Draft</option>
          <option value="EOL">End of life</option>
          <option value="ARCHIVED">Archived</option>
          <option value="COMPONENT">Component</option>
        </Select>
        {statusOverride && fields.parentId === defaultValues?.parentId
          && effectiveStatus(fields.lifecycleStatus, statusOverride.parentStatus) !== fields.lifecycleStatus && (
          <p role="note" className="text-xs font-medium">
            Shown as {statusName(statusOverride.parentStatus)} at the moment, because the parent product {statusOverride.parentSku} is {statusName(statusOverride.parentStatus)}. This status applies again when the parent is Active.
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          Active products can be sold and reordered. Draft products can be purchased before publication. EOL products can sell down existing stock but are excluded from reorder forecasts. Archived products are retired. Component products are parts never sold on their own: you can buy, count and use them in kits, and they stay drafts in the shop.
        </p>
      </div>

      {/* Core fields */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <Label htmlFor="sku">SKU *</Label>
          <Input
            id="sku"
            name="sku"
            value={fields.sku}
            onChange={(ev) => set('sku', ev.target.value)}
            placeholder="e.g. OT3D-001"
            aria-invalid={!!e.sku}
            aria-describedby={e.sku ? 'sku-error' : undefined}
            className={e.sku ? 'border-destructive' : ''}
          />
          {e.sku && <p id="sku-error" className="text-xs text-destructive">{e.sku}</p>}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="type">Type *</Label>
          <Select
            id="type"
            aria-invalid={!!e.type}
            aria-describedby={e.type ? 'type-error' : undefined}
            name="type"
            value={fields.type}
            onChange={(ev) => set('type', ev.target.value)}
          >
            {PRODUCT_TYPES.map((t) => (
              <option key={t.value} value={t.value}>{t.label}</option>
            ))}
          </Select>
          {e.type && <p id="type-error" className="text-xs text-destructive">{e.type}</p>}
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="name">Name *</Label>
        <Input
          id="name"
          name="name"
          value={fields.name}
          onChange={(ev) => set('name', ev.target.value)}
          placeholder="Product name"
          aria-invalid={!!e.name}
            aria-describedby={e.name ? 'name-error' : undefined}
          className={e.name ? 'border-destructive' : ''}
        />
        {e.name && <p id="name-error" className="text-xs text-destructive">{e.name}</p>}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="categoryName">Category</Label>
        <div className="flex gap-2">
          <Input
            id="categoryName"
            aria-invalid={!!e.categoryName}
            aria-describedby={e.categoryName ? 'categoryName-error' : undefined}
            name="categoryName"
            value={fields.categoryName}
            onChange={(ev) => set('categoryName', ev.target.value)}
            list="product-category-options"
            placeholder="e.g. Apparel > T-Shirts"
          />
          {fields.categoryName.trim() && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => set('categoryName', '')}
            >
              Clear
            </Button>
          )}
        </div>
        <datalist id="product-category-options">
          {(productCategories ?? []).map((category) => (
            <option key={category.id} value={category.path} />
          ))}
        </datalist>
        <p className="text-xs text-muted-foreground">
          Type or pick from the list. Use <span className="font-mono">&gt;</span> to nest (e.g. <span className="font-mono">Apparel &gt; T-Shirts</span>). Manage the full tree in <a className="underline" href="/settings/inventory">Settings &gt; Inventory</a>.
        </p>
        {willCreateCategory && (
          <p className="text-xs text-muted-foreground">Will create new category &ldquo;{cleanedCategoryPath}&rdquo;.</p>
        )}
        {e.categoryName && <p id="categoryName-error" className="text-xs text-destructive">{e.categoryName}</p>}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-4 items-end">
        <div className="space-y-1.5">
          <Label htmlFor="preferredSupplierId">Preferred Supplier</Label>
          <Select
            id="preferredSupplierId"
            aria-invalid={!!e.preferredSupplierId}
            aria-describedby={e.preferredSupplierId ? 'preferredSupplierId-error' : undefined}
            name="preferredSupplierId"
            value={fields.preferredSupplierId}
            onChange={(ev) => set('preferredSupplierId', ev.target.value)}
          >
            <option value="">No supplier</option>
            {(supplierOptions ?? []).map((supplier) => (
              <option key={supplier.id} value={supplier.id}>{supplier.name}</option>
            ))}
          </Select>
          {e.preferredSupplierId && <p id="preferredSupplierId-error" className="text-xs text-destructive">{e.preferredSupplierId}</p>}
        </div>
        <label className="flex items-center gap-2 h-9 text-sm">
          <input
            type="checkbox"
            name="preferredSupplierLocked"
            checked={fields.preferredSupplierLocked}
            onChange={(ev) => set('preferredSupplierLocked', ev.target.checked)}
            className="h-4 w-4 rounded border-border"
          />
          Lock supplier
        </label>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="description">Description</Label>
        <Textarea
          id="description"
          name="description"
          value={fields.description}
          onChange={(ev) => set('description', ev.target.value)}
          placeholder="Optional product description"
          rows={3}
        />
      </div>

      {/* Child selector — simple variants, bundle variants, and BOM variants live under a variable parent */}
      {CHILD_PRODUCT_TYPES.has(fields.type) && (
        <div className="space-y-1.5">
          <Label htmlFor="parentId">Parent Product</Label>
          <Select
            id="parentId"
            aria-invalid={!!e.parentId}
            aria-describedby={e.parentId ? 'parentId-error' : undefined}
            name="parentId"
            value={fields.parentId}
            onChange={(ev) => set('parentId', ev.target.value)}
          >
            <option value="">— None —</option>
            {variableProducts.map((p) => (
              <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>
            ))}
          </Select>
          <p className="text-xs text-muted-foreground">
            {fields.type === 'VARIANT'
              ? 'Simple variants must stay attached to a variable parent.'
              : 'Leave blank for a standalone product, or select a variable parent to make this a child variant.'}
          </p>
          {e.parentId && <p id="parentId-error" className="text-xs text-destructive">{e.parentId}</p>}
        </div>
      )}

      {/* Identifiers */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <Label htmlFor="barcode">Barcode / EAN</Label>
          <Input
            id="barcode"
            aria-invalid={!!e.barcode}
            aria-describedby={e.barcode ? 'barcode-error' : undefined}
            name="barcode"
            value={fields.barcode}
            onChange={(ev) => set('barcode', ev.target.value)}
            placeholder="e.g. 5060000000000"
          />
          {e.barcode && <p id="barcode-error" className="text-xs text-destructive">{e.barcode}</p>}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="mpn">MPN</Label>
          <Input
            id="mpn"
            aria-invalid={!!e.mpn}
            aria-describedby={e.mpn ? 'mpn-error' : undefined}
            name="mpn"
            value={fields.mpn}
            onChange={(ev) => set('mpn', ev.target.value)}
            placeholder="e.g. ABC-123"
          />
          {e.mpn && <p id="mpn-error" className="text-xs text-destructive">{e.mpn}</p>}
        </div>
      </div>

      {/* Customs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <Label htmlFor="hsCode">HS Code</Label>
          <Input
            id="hsCode"
            name="hsCode"
            value={fields.hsCode}
            onChange={(ev) => set('hsCode', ev.target.value)}
            placeholder="e.g. 3926.90"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="countryOfOrigin">Country of Origin</Label>
          <Select
            id="countryOfOrigin"
            name="countryOfOrigin"
            value={fields.countryOfOrigin}
            onChange={(ev) => set('countryOfOrigin', ev.target.value)}
          >
            {/* bhdm.7: a legacy invalid stored origin is preserved as a sentinel option (so an unrelated edit
                doesn't silently erase it). While it is active the blank option is hidden and the server rejects a
                blank/unchanged submission, forcing the operator to pick a real country. */}
            {fields.countryOfOrigin && !toIsoCountryCode(fields.countryOfOrigin) ? (
              <option value={fields.countryOfOrigin}>{fields.countryOfOrigin} (invalid — choose a country)</option>
            ) : (
              // o3d-vj5 (option a): show that an UNSET origin is not blank downstream — customs/WMS send
              // the default. Display-time only; nothing is persisted, so a later real origin still wins.
              <option value="">— Not set (customs/WMS send {defaultCountryOfOriginLabel()}) —</option>
            )}
            {COUNTRY_LIST.map((c) => (
              <option key={c.code} value={c.code}>{c.name}</option>
            ))}
          </Select>
          {!fields.countryOfOrigin && (
            <p className="text-[11px] text-muted-foreground leading-tight">
              Leave blank to send the default ({defaultCountryOfOriginLabel()}) to customs/WMS; set a
              country to declare the true origin.
            </p>
          )}
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="customsDescription">Customs Description</Label>
        <Input
          id="customsDescription"
          name="customsDescription"
          value={fields.customsDescription}
          onChange={(ev) => set('customsDescription', ev.target.value)}
          placeholder="Goods description for customs paperwork"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="giftCard">Gift card</Label>
        <Select
          id="giftCard"
          name="giftCard"
          value={giftCard.answer}
          onChange={(ev) => setGiftCard({ answer: ev.target.value as GiftCardAnswer, touched: true })}
          aria-describedby="giftCard-help"
        >
          {giftCardOptions.map((answer) => (
            <option key={answer} value={answer}>{GIFT_CARD_ANSWER_LABELS[answer]}</option>
          ))}
        </Select>
        <input type="hidden" name="giftCardTouched" value={giftCard.touched ? 'true' : 'false'} />
        <p id="giftCard-help" className="text-xs text-muted-foreground">
          Selling a gift card is not a sale: the money is owed to its holder. With Yes, new order lines for this product post to the gift card
          liability account, with No VAT, instead of Sales. Not answered means nobody has said yet, and a webshop order can still mark the
          product; once you answer Yes or No you can change between the two. Changing it on a variable product changes its variations too.
          Lines already on orders are not changed. Saved only for users who may edit prices.
        </p>
      </div>

      {/* Pricing — hidden for VARIABLE products (price comes from variants) */}
      {fields.type === 'VARIABLE' ? (
        <p className="text-sm text-muted-foreground">Prices are set on individual variants.</p>
      ) : (
      <div className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="salesPriceBase">Regular Price ({baseCurrency.code})</Label>
            <Input
              id="salesPriceBase"
              name="salesPriceBase"
              type="number"
              step="0.0001"
              min="0"
              value={fields.salesPriceBase}
              onChange={(ev) => set('salesPriceBase', ev.target.value)}
              placeholder="0.00"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="salePriceBase">Sale Price ({baseCurrency.code})</Label>
            <Input
              id="salePriceBase"
              name="salePriceBase"
              type="number"
              step="0.0001"
              min="0"
              value={fields.salePriceBase}
              onChange={(ev) => set('salePriceBase', ev.target.value)}
              placeholder="0.00"
            />
          </div>
        </div>
        {/* Not without the price permission: the action sends no value then, as it sends no prices. */}
        {canEditPrices && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="soldFree"
                checked={fields.soldFree}
                onChange={(ev) => set('soldFree', ev.target.checked)}
                aria-describedby="soldFree-help"
                className="h-4 w-4"
              />
              <Label htmlFor="soldFree" className="cursor-pointer">
                Sold free of charge
              </Label>
            </div>
            {/* Posted as a word, so that a form without the box (no price permission, a variable parent) leaves the stored value. */}
            <input type="hidden" name="soldFree" value={fields.soldFree ? 'true' : 'false'} />
            <p id="soldFree-help" className="text-xs text-muted-foreground">
              The webshop refuses a product with a price of 0 unless this is ticked.
            </p>
            {unmarkedZero && (
              <p role="status" className="text-sm text-destructive">
                This product has a price of 0 and is not marked, so the webshop refuses it.
              </p>
            )}
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            id="salesPriceTaxInclusive"
            name="salesPriceTaxInclusive"
            checked={fields.salesPriceTaxInclusive}
            onChange={(ev) => set('salesPriceTaxInclusive', ev.target.checked)}
            className="h-4 w-4"
          />
          <Label htmlFor="salesPriceTaxInclusive" className="cursor-pointer">
            Prices are tax-inclusive
          </Label>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="taxCategory">Tax Category</Label>
          <Select
            id="taxCategory"
            name="taxCategory"
            value={fields.taxCategory}
            onChange={(ev) => set('taxCategory', ev.target.value as typeof fields.taxCategory)}
          >
            <option value="STANDARD">Standard</option>
            <option value="REDUCED">Reduced</option>
            <option value="SECOND_REDUCED">2nd Reduced</option>
            <option value="ZERO">Zero-rated</option>
            <option value="EXEMPT">Exempt</option>
          </Select>
          <p className="text-xs text-muted-foreground">
            The effective VAT rate is resolved at order time from this category and the destination country.
          </p>
        </div>
      </div>
      )}

      {/* Stock unit + behaviour */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div className="space-y-1.5">
        <Label htmlFor="stockUnit">Stock Unit</Label>
        <Select id="stockUnit" name="stockUnit" value={fields.stockUnit} onChange={(ev) => set('stockUnit', ev.target.value)} className="w-32 font-mono">
          {(stockUnitOptions ?? ['pcs']).map((u) => (
            <option key={u} value={u}>{u}</option>
          ))}
        </Select>
        <p className="text-xs text-muted-foreground">Define additional units in Settings &gt; Purchase Units</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="oversellAllowed">When out of stock</Label>
        <Select
          id="oversellAllowed"
          name="oversellAllowed"
          value={fields.oversellAllowed ? 'true' : 'false'}
          onChange={(ev) => set('oversellAllowed', ev.target.value === 'true')}
        >
          <option value="false">Stop selling</option>
          <option value="true">Continue selling</option>
        </Select>
        <p className="text-xs text-muted-foreground">For backorders of orders in IMS. The webshop goes by Webshop pre-order instead.</p>
        {/* A variable parent is never in a basket: its variants have their own mark. */}
        {fields.type !== 'VARIABLE' && (
          <div className="space-y-1.5 pt-2">
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="webshopPreorder"
                checked={fields.webshopPreorder}
                onChange={(ev) => set('webshopPreorder', ev.target.checked)}
                aria-describedby="webshopPreorder-help"
                className="h-4 w-4"
              />
              <Label htmlFor="webshopPreorder" className="cursor-pointer">
                Webshop pre-order
              </Label>
            </div>
            {/* Posted as a word, so that a form without the box leaves the stored value. */}
            <input type="hidden" name="webshopPreorder" value={fields.webshopPreorder ? 'true' : 'false'} />
            <p id="webshopPreorder-help" className="text-xs text-muted-foreground">
              When sold out, the webshop still sells this product as a pre-order. Without the tick it shows as out of stock.
            </p>
          </div>
        )}
      </div>
      </div>

      {/* Image */}
      <div className="space-y-1.5">
        <Label htmlFor="imageUrl">Product Image URL</Label>
        <Input
          id="imageUrl"
          name="imageUrl"
          value={fields.imageUrl}
          onChange={(ev) => set('imageUrl', ev.target.value)}
          placeholder="https://…"
        />
        {fields.imageUrl && (
          <div className="mt-2 w-24 h-24 rounded-lg border border-border overflow-hidden bg-muted">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={fields.imageUrl}
              alt="Product"
              className="w-full h-full object-contain"
              onError={() => set('imageUrl', '')}
            />
          </div>
        )}
      </div>

      {/* Dimensions + Weight */}
      <div className="space-y-1.5">
        <Label className="text-sm font-medium">Dimensions &amp; Weight</Label>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 *:min-w-0">
          <div className="space-y-1">
            <Label htmlFor="widthCm" className="text-xs text-muted-foreground">Width (cm)</Label>
            <Input id="widthCm" name="widthCm" type="number" step="0.01" min="0"
              value={fields.widthCm} onChange={(ev) => set('widthCm', ev.target.value)}
              placeholder="0.00" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="heightCm" className="text-xs text-muted-foreground">Height (cm)</Label>
            <Input id="heightCm" name="heightCm" type="number" step="0.01" min="0"
              value={fields.heightCm} onChange={(ev) => set('heightCm', ev.target.value)}
              placeholder="0.00" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="depthCm" className="text-xs text-muted-foreground">Depth (cm)</Label>
            <Input id="depthCm" name="depthCm" type="number" step="0.01" min="0"
              value={fields.depthCm} onChange={(ev) => set('depthCm', ev.target.value)}
              placeholder="0.00" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="weight" className="text-xs text-muted-foreground">Weight (kg)</Label>
            <Input id="weight" name="weight" type="number" step="0.0001" min="0"
              value={fields.weight} onChange={(ev) => set('weight', ev.target.value)}
              placeholder="0.000" />
          </div>
        </div>
      </div>

      {/* Replenishment lead time */}
      <div className="space-y-1.5">
        <Label htmlFor="leadTimeDays" className="text-sm font-medium">Lead time (days)</Label>
        <Input id="leadTimeDays" name="leadTimeDays" type="number" step="1" min="1"
          value={fields.leadTimeDays} onChange={(ev) => set('leadTimeDays', ev.target.value)}
          placeholder={defaultValues?.observedLeadTimeDays != null ? String(defaultValues.observedLeadTimeDays) : '14'} />
        <p className="text-xs text-muted-foreground">
          {defaultValues?.observedLeadTimeDays != null
            ? `Leave blank to use the value auto-derived from purchase-order history (${defaultValues.observedLeadTimeDays} days). Enter a value to override it.`
            : 'Leave blank to use the auto-derived value once purchase-order history exists (defaults to 14 days). Enter a value to override it.'}
        </p>
      </div>

      {/* Actions — inline mode portals Save into the page header; dialog mode keeps a footer */}
      {!inline && (
        <DialogFooter>
          {onClose && (
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
          )}
          <Button type="submit" disabled={isPending}>
            {isPending ? 'Saving…' : 'Save Product'}
          </Button>
        </DialogFooter>
      )}
    </form>
  )

  const typeConfirmation = (
    <ConfirmDialog
      open={confirmingType}
      onOpenChange={setConfirmingType}
      title={trackingChange === 'stop' ? 'Stop tracking stock for this product?' : 'Start tracking stock for this product?'}
      description={trackingChange === 'stop' ? (
        <>
          <p>The type changes from Simple to Non-Inventory. IMS stops tracking stock for this product.</p>
          <p>If it is in your shop, IMS stops updating the shop&apos;s stock figure. Turn off stock management for it in the shop.</p>
          <p>If the product has had any stock movement, you cannot change it back here.</p>
        </>
      ) : (
        <>
          <p>The type changes from Non-Inventory to Simple. IMS starts tracking stock for this product, starting at 0.</p>
          <p>Add any stock you already hold with a stock adjustment. If it is in your shop, the next stock update sends the IMS figure, so the shop can show it as out of stock until then.</p>
        </>
      )}
      confirmLabel="Change type and save"
      onConfirm={() => {
        typeConfirmed.current = true
        setConfirmingType(false)
        formRef.current?.requestSubmit()
      }}
    />
  )

  if (inline) return <>{formContent}{typeConfirmation}</>

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent showCloseButton={false} className="max-w-2xl sm:max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title ?? 'Product'}</DialogTitle>
        </DialogHeader>
        {formContent}
        {typeConfirmation}
      </DialogContent>
    </Dialog>
  )
}
