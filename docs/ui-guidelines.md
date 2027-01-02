# UI guidelines

The rules every IMS screen follows. They exist so the interface is easy to read, uses colour for meaning, and is usable by everyone (keyboard, screen reader, low vision, colour-blind, phone). Every UI change follows this page; reviewers check against it.

The look is the approved "Clear & calm" design (option D of the 2026 GUI options): calm neutral surfaces so exceptions stand out, a blue action colour, and a top bar with the sidebar toggle, status pills, global search, theme toggle and user menu.

## 1. Accessibility (WCAG 2.2 AA is the minimum)

- Text contrast at least 4.5:1 (3:1 for large text). UI components, borders of inputs, focus indicators and meaningful graphics at least 3:1. The token pairs are checked by `tests/ui/design-tokens-contrast.test.ts`, which fails CI under AA, so use the tokens and not raw hex values.
- A visible focus ring of at least 2 px on every interactive element. The global `:focus-visible` rule in `app/globals.css` provides a 3 px ring; do not remove it with `outline-none` unless you replace it with something equally visible.
- Every input has a linked label (`<Label htmlFor>` or wrapping label). Icon-only buttons and links have an accessible name (`aria-label`).
- Everything works from the keyboard. No mouse-only controls, no focus traps outside dialogs. Dialogs, menus and tabs use the Radix/Base UI patterns we already have; do not hand-roll them.
- Targets are at least 24 by 24 px (prefer 36 to 44 px for primary controls). `app/globals.css` gives a button that holds only an icon that minimum.
- An accessible name for an icon-only control says what it does and to which record (`Delete warehouse Cambridge`). `tests/ui/icon-only-names.test.ts` fails on an unnamed one.
- An empty table header cell gets a hidden word (`<span className="sr-only">Actions</span>`).
- Text is 12 px (`text-xs`) or larger. Do not fade text with opacity to show that a record is inactive; use `text-muted-foreground`.
- Never information by colour alone: a status is colour, icon and word together (`StatusBadge`).
- Respect reduced motion (the base stylesheet already shortens animation when the user asks).
- Works at 200% zoom and at 390 px width without horizontal scrolling of the page (tables may scroll inside a labelled region).
- Skip link, one `<h1>` per page, landmarks (`header`, `nav` with a label, `main`, `role="search"`).

Automated: `eslint-plugin-jsx-a11y` runs in lint (existing violations are listed in `eslint-a11y-baseline.mjs`; that file may only shrink), and the Playwright suite runs an axe smoke over the main pages (`e2e/accessibility.spec.ts`), failing on serious or critical violations.

## 2. HMI (status at a glance)

One colour means one thing everywhere. The meanings are defined once, in `lib/ui/status.ts`:

| Tone | Meaning | Token classes |
| --- | --- | --- |
| danger (red) | needs action, error | `bg-danger-soft text-danger-ink`, `bg-danger-solid` |
| warning (amber) | attention, not yet an error | `bg-warning-soft text-warning-ink` |
| success (green) | done, OK | `bg-success-soft text-success-ink` |
| info (blue) | in progress, informational | `bg-info-soft text-info-ink` |
| neutral (grey) | nothing to act on: draft, closed, cancelled, archived | `bg-neutral-soft text-neutral-ink` |
| cat-1 to cat-8 | categories (tags, chart series, product types), never a state | `bg-cat-1-soft text-cat-1-ink`, `bg-cat-1` |

- Colour is reserved for meaning. Do not use a state colour decoratively.
- The background is calm; exceptions are the loudest thing on the page. Lists of alerts and exceptions are ranked by priority (needs action first).
- Primary actions sit in the same place on every screen (top right of the page header, or the right end of a dialog footer).
- On a small screen, fixed parts take as little height as possible. Use the `compact:` variant (below `md` wide, or 500 px high or less, so a phone held sideways counts): page headers scroll away there, and only the row with the form's actions (Cancel, Save) may stay fixed.
- Confirm destructive actions with a dialog that states the consequence ("This cancels 3 allocations and cannot be undone"), using `ConfirmDialog`, never the browser `confirm()`.
- Feedback is immediate and local: a toast or an inline message next to the thing that was acted on.
- Plain-language labels. No raw enum codes (`PENDING_PAYMENT`), ISO timestamps or internal ids as visible text.

## 3. Readability

- Base font 16 px, line height at least 1.5, a clear type scale (page title, section title, body, small).
- Money and quantities use tabular figures and are right-aligned (the `.num` class, or `tabular-nums text-right`). One money, date and number formatter per concern (`lib/utils` `formatMoney`, `useFormatDateTime`); do not format inline. Screens are in UK English and the currency symbol follows one rule, in `lib/money-symbol.ts`: £, €, $, C$ and ¥ in front without a space (`€1,190.00`, negative `-€1,190.00`); kr and the other postfix symbols behind with a no-break space (`1,190.00 kr`). A symbol beside an amount input follows the same rule (`symbolPosition`).
- Line length about 80 characters for running text.
- Dense tables keep adequate row padding; use zebra rows only when the table is wide.

## 4. Using the building blocks

- Status of a record: `<StatusBadge domain="salesOrder" status={so.status} />` (`components/ui/status-badge.tsx`). Add new statuses to `lib/ui/status.ts`; never write a private status to colour or wording map in a screen. A map keyed by a Prisma enum is typed `satisfies Record<ThatEnum, ...>`, so a new enum value fails the type check until it has a word. Wording for filters and sentences comes from `statusSpec(domain, status).label`. `tests/ui/private-status-map.test.ts` fails on a private map in `app/`, `components/` or `lib/`.
- Domains: records (`salesOrder`, `purchaseOrder`, `transfer`, `stockCount`, `manufacturing`, `shipment`, `productLifecycle`), the supplier portal's wording (`supplierPurchaseOrder`, same colour and icon as the purchase order), derived states (`refund`, `orderPayment`, `salesInvoicing`, `fulfilment`, `purchaseInvoice`), and integration rows (`supplierCreditNote`, `accountingSync`, `shoppingSync`, `wmsPush`, `wmsOrder`, `wmsAsn`, `returnExpectation`, `warehouseReturn`, `email`, `paymentMatch`, `activityLevel`, `wmsSyncJob`, `wmsMutation`, `outbox`, `ledgerCreditNote`, `negativeStock`, `returnStage`, `connectionTest`).
- A flag or other non-status chip ("Quote", "Expired", "Low stock"): `<ToneBadge tone="warning">Low stock</ToneBadge>` (`size="sm"` in tables, `icon` to replace the tone's icon; `title` and `data-*` pass through). A grouping tag: `<CategoryBadge tone="cat-3">`.
- Header status pills: `<StatusPill tone="danger" count={n} href="..." />`.
- Colours in tailwind classes come from the theme tokens in `app/globals.css` (`bg-background`, `text-muted-foreground`, `bg-primary`, `bg-danger-soft`, ...). Light and dark values are defined together there, and every pair used together is contrast-tested. If you add a token pair, add it to the test.
- Status text uses the ink tokens (`text-success-ink`, `text-warning-ink`, `text-danger-ink`, `text-info-ink`). The old `text-green-600`-style classes (500 and 600) are pointed at the same inks in `app/globals.css`. A 700 or darker palette text colour needs a `dark:` partner or its own light background.
- Decorative exemptions from the contrast test are explicit and commented in the test: hairline borders, the amber accent bar on a KPI card (always next to text), disabled controls.

## 5. Feedback, and small screens

- `useToast()` (`components/ui/toast.tsx`, mounted in the dashboard layout): `success` closes by itself, `warning` and `error` stay. An error is ALSO written next to the control or panel that caused it. Pass server text through `errorSentence` (`lib/ui/error-sentence.ts`), which drops class-name prefixes and adds the next step for known messages. Used on the sales order page so far; other screens still to be converted.
- Below 1024 px the sidebar starts hidden until the person chooses (`lib/ui/sidebar-default.ts`).
- Workflow buttons are at least 40 px high below 1024 px and on touch screens (`TOUCH` in `components/sales/so-detail-layout.ts`).
- Action that undoes work (such as Reopen for repack) goes in the row's overflow menu, in the destructive style, not beside the forward action.

## 6. Known gaps (to be done per screen)

Notices and banners (boxes of explanation, not chips), dashboard chart colours, and a few coloured text marks still use hard-coded `bg-*` / `text-*` palette colours. Integration type codes (accounting posting types, event kinds, WMS actions) are still printed as stored. Existing jsx-a11y violations are in `eslint-a11y-baseline.mjs`.
