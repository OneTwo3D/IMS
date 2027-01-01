/**
 * THE PINNED INVENTORY OF EVERY SURFACE THAT PUBLISHES A REVENUE / PROFIT / MARGIN / NET / AOV
 * FIGURE, AND WHAT EACH ONE DOES ABOUT REFUNDS.
 *
 * -----------------------------------------------------------------------------------------------
 * WHY THIS FILE EXISTS
 * -----------------------------------------------------------------------------------------------
 * o3d-iigc ran four rounds. Each one declared its enumeration complete. Each one was wrong:
 *
 *   round 1  fixed two surfaces a sibling had left, and missed two more.
 *   round 2  found them, and diagnosed the miss — the sweep had followed a helper module's
 *            IMPORTERS instead of its DOCSTRINGS, and two dead exports were the receipt.
 *   round 3  fixed the table cells and missed the summary cards, the dashboard and the exports.
 *   round 4  swept BY PRODUCER, found a fifth surface, declared the consumer list complete — and
 *            walked straight past `dashboard.ts` `topProducts.netRevenue`, filing it in its own
 *            notes as "a naming issue, not a basis one". It was the same defect. Round 5 fixed it.
 *
 * Four different search strategies, four misses. The common failure is that every one of them
 * searched by RELATIONSHIP — who imports what, who calls what, who produces what — and a surface
 * that participates in no relationship the searcher happened to traverse is invisible. So round 5
 * swept by FIELD NAME instead: every identifier in the repository whose name contains revenue,
 * profit, margin, netSales/netTotal/netAmount/netValue, avgOrder/aov, grossSales or turnover,
 * whether it is DECLARED (a producer emitting it), READ (`row.netRevenue` — a consumer rendering
 * it), or QUOTED (a CSV column key). A name cannot hide from that; a relationship can.
 *
 * The result is pinned below, and `tests/analytics/refund-figure-surface-coverage.test.ts` re-runs
 * that sweep on every test run and fails on anything it finds that is not listed here. A SEVENTH
 * SURFACE THEREFORE CANNOT ARRIVE SILENTLY: it arrives as a red test naming the file and the field,
 * and the only way to make it green is to write down what that figure does about refunds.
 *
 * -----------------------------------------------------------------------------------------------
 * WHAT THE THREE TREATMENTS MEAN
 * -----------------------------------------------------------------------------------------------
 * `basis-aware`          The figure buckets each refund by its stamped basis, subtracts only the
 *                        NET-basis credit from an ex-VAT figure, reports the credit it could not
 *                        place, and publishes a bound marker. This is the fixed state.
 *
 * `refund-blind`         The figure deliberately does not net off refunds. THIS IS SOMETIMES
 *                        CORRECT — a gross-sales tile, a lifetime-turnover figure and a
 *                        product-ranking are all legitimately refund-blind — and sometimes it is a
 *                        defect that is declared and disclosed rather than fixed today. Either way
 *                        blindness becomes a STATED PROPERTY instead of an oversight, and where the
 *                        figure could be mistaken for a net one the entry carries a `disclosure`
 *                        that must appear at the render site.
 *
 * `not-refund-sensitive` No refund can move the figure: ledger postings, account-code settings,
 *                        COGS-only ratios, and a couple of identifiers that merely LOOK like
 *                        figures (PDF page margins). Listed anyway — deciding what is "obviously
 *                        not a figure" before you look is how you skip the one that was.
 *
 * -----------------------------------------------------------------------------------------------
 * KEEP THIS FILE IMPORT-FREE
 * -----------------------------------------------------------------------------------------------
 * For the same reason `derived-figure-bound.ts` is: the disclosure strings are read by server
 * report producers AND could reasonably be read by a page, and a stray import here would drag
 * whatever it pulls into a browser chunk. Data and strings only.
 */

export type RefundTreatment = 'basis-aware' | 'refund-blind' | 'not-refund-sensitive'

export type RefundFigureSurface = {
  /** Repo-relative POSIX path of the file the sweep found. */
  file: string
  /**
   * Every figure-named identifier the sweep finds in that file. Pinned at this granularity ON
   * PURPOSE: round 4's miss was a NEW figure inside an ALREADY-LISTED file, so a file-level pin
   * would not have caught the very thing this inventory exists to catch.
   */
  figures: readonly string[]
  treatment: RefundTreatment
  /** Why. Every entry has one — an entry without a reason is the oversight, just written down. */
  reason: string
  /**
   * For a `refund-blind` figure a reader could mistake for a net one: the sentence they must be
   * shown. The coverage test asserts this exact string is present in `file`, so deleting the
   * notice fails the build rather than quietly restoring the blindness.
   */
  disclosure?: string
}

// ---------------------------------------------------------------------------------------------
// The disclosures. One constant per report family, imported by the producer AND (for the CSVs) by
// the export route, so the page and the file cannot drift apart on what the figure means.
// ---------------------------------------------------------------------------------------------

/**
 * o3d-kyey REPLACED THE THREE `REFUND_BLIND_NOTICE_*` SENTENCES THESE REPORTS CARRIED.
 *
 * Round 5 declared the blindness rather than fixing it, on the grounds that a stated property beats
 * an oversight. It does — and a stated defect is still a defect. The three reports now bucket every
 * credit by its stamped basis, subtract only the bucket that is the same unit as the figure, publish
 * the rest beside it and mark what the figure then is. The sentences below say what the reader is
 * now looking at, and each one leads with WHICH CREDIT WAS TAKEN OFF, because "net of refunds" with
 * no basis named is the ambiguity that produced the original defect.
 */

/** Sales report: order totals as invoiced, with a gross-basis net figure beside them. */
export const REFUND_BASIS_NOTICE_SALES =
  'Revenue is goods sold, excluding VAT, after discounts, on orders the shop took in the period; net revenue is that less the refunds of those goods excluding VAT, converted from stored figures only. Shipping is in neither, and duty and fees charged to customers are not sales: revenue plus shipping, duty and fees and VAT is the order total. A refund recorded including VAT or on an unknown basis that the stored figures cannot convert is listed in its credit column and not subtracted, and net revenue is then stated as at most (at least, where that credit is negative; about, where it is both) the figure shown. Rows are ranked on net revenue.'

/** Customer Mix: gross revenue as invoiced, plus a gross-basis net figure and an ex-VAT profit. */
export const REFUND_BASIS_NOTICE_CUSTOMER_MIX =
  'Revenue is goods sold, excluding VAT, after discounts; net revenue is that less the refunds of those goods excluding VAT, and share of revenue is measured on it, so a customer who returned everything no longer ranks on what they originally bought. Shipping is not in revenue, and duty and fees charged to customers are not sales. AR exposure is what is owed, so it includes VAT and is less the refunds including VAT. A refund whose basis the stored figures cannot convert is listed beside the figure and not subtracted, and the figure is then stated as at most (at least, where that credit is negative; about, where it is both) the one shown.'

/** Gross Margin: ex-VAT dispatched line revenue, net of net-basis credit, against posted COGS. */
export const REFUND_BASIS_NOTICE_GROSS_MARGIN =
  'Revenue is dispatched ex-VAT sales-line revenue, after order discounts, LESS the net-basis credit of refunds dated in the period, on the day the shop made them, else the day IMS recorded them (refunds of those goods excluding VAT; a VAT-inclusive refund is converted where the stored figures allow), so a fully credited sale no longer shows its original revenue and margin. A refund that cannot be converted, or has no recorded basis, is reported but not deducted, and marks revenue and gross profit ≤ (the true figures are at most the ones shown), ≥ where all of that credit is negative (at least the ones shown), or ? where it is both positive and negative; margin and contribution are ratios whose numerator and denominator both move, so they are marked (?) instead — a bound exists but its direction is not established.'

/**
 * COGS report: ex-VAT sales-line revenue behind each dispatch, net of the net-basis credit (o3d-rv4a).
 *
 * THE NAME CHANGED WITH THE BEHAVIOUR, ON PURPOSE. While this said `REFUND_BLIND_NOTICE_…` any stale
 * reference to it compiled, and the round-5 disclosure would have gone on standing beside the
 * correction — which is the one failure mode a whole-file `includes` check cannot see. Renaming makes
 * every such site a compile error instead. (Same device as o3d-la3n r3's `show` -> `showAmount`.)
 */
export const REFUND_BASIS_NOTICE_COGS_MARGIN =
  'Revenue is the ex-VAT sales-line revenue, after order discounts, behind each dispatch LESS the net-basis credit of refunds dated in the period, on the day the shop made them, else the day IMS recorded them, against those same orders (refunds of those goods excluding VAT; a VAT-inclusive refund is converted where the stored figures allow), so a fully credited sale no longer shows its original revenue and margin. Refunds of shipping, duty, fees and gift cards are not refunds of sales and are not taken off. A refund that cannot be converted, or has no recorded basis, is reported but NOT deducted — nothing is converted by a guessed rate — and marks revenue and gross margin ≤ (the true figures are at most the ones shown), ≥ where all of that credit is negative (at least the ones shown), or ? where it is both positive and negative; margin % is a ratio whose numerator and denominator both move, so where its direction is not established it is marked (?) instead. Credit that reached no row is stated separately on its own basis and bounds the totals even where it is the figure’s own unit. Inventory Turnover is COGS over average inventory value and no refund moves either input.'

/** The COGS report takes a refund off revenue and never off cost, so it says where the two land. */
export const COGS_REFUND_COST_NOTICE =
  'A refund is taken off revenue in the period the shop made it (else the day IMS recorded it). It takes no cost off this report: the cost of goods returned to stock stays in COGS on the day they were dispatched, so the revenue and the cost of one refund can be in different periods.'

/**
 * COGS report: WHY A FOOTER MAY NOT EQUAL THE SUM OF THE ROWS ABOVE IT (o3d-rv4a r3; rewritten r4 and r5,
 * Codex round 4 MEDIUM 1 and round 5 MEDIUM 1).
 *
 * THE CAUSES, READ OFF HOW EACH FOOTER IS BUILT (getCogsReport / aggregateCogsReport), not assumed:
 *   - Qty and COGS footers: the sum of every group's figure, all pages.
 *   - Revenue and margin footers: the sum of every group's figure where revenue was matched, all pages. A
 *     withheld row prints `Unmatched` and contributes to neither the column nor the footer.
 *   - The three credit footers: every group's credit, all pages, PLUS the credit that reached no row
 *     (`unattributed` and `outsideReport`), which no row shows. Round 4 said rounding and pagination were
 *     the only causes; on a one-page report with an outside-report refund every credit cell reads zero
 *     while the footer does not.
 * So every footer can differ from its visible column by display rounding (each row and each total is
 * rounded once, on its own) and by pagination; the credit footers can also differ by off-report credit.
 * The sentence states exactly those three and nothing about bounds, currencies or pennies (round 4).
 */
export const DISPLAY_ROUNDING_NOTICE_COGS =
  'Each row and each total is rounded independently for display, so the rows may not add up exactly to the total, which also covers every page of the report rather than just the rows shown. The credit totals also include credit that reached no row, listed under the off-report credit lines.'

/** What the Returns report prints where a period's credit is not on one basis. */
export const RETURNS_MIXED_BASIS_MARKER = 'Mixed basis'

/** Why it prints that. */
export const RETURNS_MIXED_BASIS_NOTICE =
  'Refund values are shown on their own recorded basis. Where a row or the period mixes NET (ex-VAT) and GROSS (VAT-inclusive) credits, no single total is shown — adding the two gives an amount on neither basis — and the NET, GROSS and unproven-basis columns carry the whole credit instead. Rows with no single stated value sort last.'

/**
 * Why the Returns report shows exchanges apart. A return recorded with an exchange is returned AND replaced: the replacement lines sit on the SAME order, so the order's invoiced total and every revenue figure already
 * include them, and the credit note is not a lost sale. The report therefore counts those returns as exchanged and shows the credit that was NOT exchanged as the refund that really left.
 */
export const RETURNS_EXCHANGE_NOTICE =
  'A return recorded with an exchange is shown as exchanged: its units count in Refunded and in Exchanged, and the replacement items added to the same order are counted in Replacement qty. The credit of an exchanged return is shown in Exchanged refund value, and only the credit that was not exchanged is shown as Lost refund value, so a swap is not read as a lost sale. Return rate excluding exchanges leaves the exchanged units out.'

// ---------------------------------------------------------------------------------------------
// The inventory. Generated from the field-name sweep, then classified by hand, one file at a time.
// ---------------------------------------------------------------------------------------------

/**
 * o3d-remove-parked-connectors — FIVE ENTRIES WERE REMOVED WITH A RETIRED CONNECTOR.
 *
 * Five files of a retired connector, all classified `not-refund-sensitive` ("ledger posting / out of
 * scope by owner instruction"), left the tree. `tests/analytics/refund-figure-surface-coverage.test.ts`
 * refuses a STALE entry — one naming a file the tree no longer has — so they had to go in the same
 * commit as the removal.
 *
 * THIS CENSUS IS NOT LEFT VACUOUS BY THAT: its population is every file in the tree that mentions a
 * refund-sensitive figure name, the sweep is re-run from the tree on every test run, and 80-odd
 * entries remain. What changed is only that the five retired-connector files are no longer in the tree to
 * classify.
 */
export const REFUND_FIGURE_SURFACES: readonly RefundFigureSurface[] = [
  {
    file: 'lib/domain/nightly-check/words.ts',
    figures: ['revenue_posted_without_payment', 'sales_order_deferred_revenue_stranded', 'sales_order_inventory_allocated_without_revenue_deferral', 'shipment_posted_missing_revenue_amount'],
    treatment: 'not-refund-sensitive',
    reason: 'Codes of nightly check findings, each mapped to a plain sentence. No revenue figure is computed or shown.',
  },
  {
    file: 'lib/domain/sales/refund-before-cancel.ts',
    figures: ['revenueDeferralBasis', 'revenueDeferralUnwindInvoiceId', 'revenueDeferralUnwindOwedAt', 'revenueDeferralUnwoundAmount', 'revenueDeferredDate'],
    treatment: 'not-refund-sensitive',
    reason: 'Read only to tell whether the order\'s invoice is gone before the order page offers Refund; no figure is shown or summed.',
  },
  {
    file: 'lib/domain/erasure/erasure-classification.ts',
    figures: ['revenueDeferredBatchRef', 'revenueDeferralUnwindReason', 'revenueDeferralUnwindRef', 'revenueDeferralUnwindInvoiceId'],
    treatment: 'not-refund-sensitive',
    reason:
      'A catalogue of column NAMES for the personal-data erasure (one entry is the ledger batch reference column, classified not-personal). It computes and displays no figure.',
  },
  {
    file: 'app/(dashboard)/analytics/_components/sales-analytics-page-utils.ts',
    figures: ['grossProfitBase', 'grossProfitBaseBound', 'loadMarginAnalyticsReportForPage', 'margin', 'marginPct', 'marginPctBound', 'netRevenue', 'netRevenueBase', 'netRevenueBaseBound', 'netRevenueBound', 'netRevenueExVatBase', 'revenue', 'revenueBase', 'revenueBaseBound', 'profitExcludedOrders', 'netRevenueExVatBaseBound'],
    treatment: 'basis-aware',
    reason:
      'Loader/empty-totals shim for the six sales analytics reports. It carries their figure names but computes nothing; the treatment is the producer’s, and the empty-totals fallback publishes zeroes (with exact bounds) only when the source scan was refused, which the page states separately.',
  },
  {
    file: 'app/(dashboard)/analytics/_components/sales-analytics-report.tsx',
    figures: ['margin'],
    treatment: 'not-refund-sensitive',
    reason:
      '`margin` here is the report-key union member for the Gross Margin page, not a figure.',
  },
  {
    file: 'app/(dashboard)/analytics/cogs/page.tsx',
    figures: ['grossMarginBase', 'grossMarginBaseBound', 'grossMarginPct', 'grossMarginPctBound', 'margin', 'marginPct', 'revenue', 'revenueBase', 'revenueBaseBound', 'revenueCapturedRows', 'cogsBaseWithRevenue'],
    treatment: 'basis-aware',
    reason:
      'Renders getCogsReport revenue net of the net-basis credit, gross margin, margin % and the per-basis credit columns, each figure with the producer\u2019s own bound marker appended AFTER the amount renderer (o3d-la3n r3: the mark is a fact about the interval and the Unmatched branch must not be able to suppress it). Every figure arrives UNROUNDED as an ExactFigure/ExactRatio and markFigure\u2019s roundExact is its only rounding: once, toward the bound beside it, to moneyCodeFractionDigits(baseCurrency) for money (the digits the formatter prints: 0 for yen, 3 for dinars), two decimals for margin %, four for qty; formatMoneyCodeExact then pins those digits and throws rather than round again. Each piece closes a double rounding found in review: Intl rounding a \u2264 to nearest (r2), Number() before the ceiling (r3), two decimals then the currency\u2019s own (r4), and the producer\u2019s six-decimal strings plus Prisma.Decimal\u2019s twenty-digit arithmetic (r5).',
  },
  {
    file: 'app/(dashboard)/analytics/customers/page.tsx',
    figures: ['grossProfitBase', 'grossProfitBaseBound', 'netRevenue', 'netRevenueBase', 'netRevenueBaseBound', 'netRevenueExVat', 'netRevenueExVatBase', 'netRevenueExVatBaseBound', 'profit', 'revenue', 'revenueBase', 'shareOfRevenuePct', 'shareOfRevenuePctBound'],
    treatment: 'basis-aware',
    reason:
      'Renders getCustomerAnalyticsReport invoiced revenue, the gross-basis net revenue, the ex-VAT net revenue gross profit is measured on, the per-basis credit columns and every bound marker; gross profit renders as the withheld word where no cost was posted. o3d-kyey.',
  },
  {
    file: 'app/(dashboard)/analytics/inventory-turnover/page.tsx',
    figures: ['turnover', 'turnoverRatio'],
    treatment: 'not-refund-sensitive',
    reason:
      'Turnover ratio and days-inventory-outstanding are COGS ÷ average inventory value. No refund line moves either input.',
  },
  {
    file: 'app/(dashboard)/analytics/margin/page.tsx',
    figures: ['grossProfitBase', 'grossProfitBaseBound', 'margin', 'marginPct', 'marginPctBound', 'profit', 'revenue', 'revenueBase', 'revenueBaseBound'],
    treatment: 'basis-aware',
    reason:
      'Renders getMarginAnalyticsReport revenue net of net-basis credit, gross profit, margin and contribution with their bound markers, the per-basis credit columns, and the credit that reached no product row. o3d-kyey.',
  },
  {
    file: 'app/(dashboard)/analytics/product-profitability/product-profitability-client.tsx',
    figures: ['currentFyProfit', 'currentFyRevenue', 'previousFyProfit', 'previousFyRevenue', 'profit', 'profitExact', 'revenue', 'revenueExact', 'unitMargin', 'unitMarginPct', 'profitBound', 'profitExcludedOrders'],
    treatment: 'basis-aware',
    reason:
      'Renders the FY revenue/profit figures and the unplaced-credit columns from app/actions/product-profitability.ts. o3d-la3n: the fourteen marked sites here \u2014 cells, footers, colouring, cards and the browser-built CSV\u2019s two bound columns \u2014 classify the producer\u2019s published INTERVAL through classifyLinearFigureBound and mark nothing themselves. Twelve of them derived a \u2264 from \u2026RefundBasisComplete, a boolean that cannot say indeterminate, and the CSV\u2019s two derived it from refundsGrossBasis + refundsUnknownBasis, a signed sum in which two opposite same-basis credits cancel; round 2 removed the boolean from the wire entirely. The filtered subtotal ADDS the rows\u2019 interval endpoints (sumLinearFigureBounds) and rounds once, at display, in the direction the relation allows \u2014 summing rounded rows could publish a ceiling below the truth (o3d-l4zz). Round 3: the mark is a fact about the INTERVAL and no property of the AMOUNT may suppress it \u2014 the two table cells hide a non-positive figure behind an em dash and still print the relation (\u201c\u2014 \u2265\u201d), because the amount renderer is passed INTO markFigure and the mark is appended after it, outside every branch a cell controls.',
  },
  {
    file: 'app/(dashboard)/analytics/purchase-stats/purchase-stats-client.tsx',
    figures: ['netAmount'],
    treatment: 'basis-aware',
    reason:
      'Renders the consistent-net purchase figure and its return-credit basis.',
  },
  {
    file: 'app/(dashboard)/analytics/sales-stats/sales-stats-client.tsx',
    figures: ['avgMarginPct', 'avgMarginPctBound', 'avgOrderValue', 'grossProfit', 'grossRevenue', 'marginBoundTitle', 'marginPct', 'marginPctBound', 'netRevenue', 'netRevenueBound', 'netTotal', 'netTotalBasis', 'totalGrossProfit', 'totalGrossRevenue', 'totalNetRevenue', 'grossProfitBound', 'profitExcludedOrders'],
    treatment: 'basis-aware',
    reason:
      'Renders every bounded sales-statistics figure, cards included, with the ratio marked separately from the linear figures. o3d-7jfq: the linear cells and cards READ the producer\u2019s netRevenueBound instead of deriving \u2264 from refundBasisComplete, which is a boolean and could not say indeterminate.',
  },
  {
    file: 'app/(dashboard)/analytics/sales/page.tsx',
    figures: ['netRevenue', 'netRevenueBound', 'revenue'],
    treatment: 'basis-aware',
    reason:
      'Renders getSalesAnalyticsReport invoiced revenue/tax/shipping/discount AND the gross-basis net revenue beside it with its bound marker and the per-basis credit columns. The invoiced columns stay invoiced on purpose — this report’s stated contract is that its totals reconcile to SalesOrder totals. o3d-kyey.',
  },
  {
    file: 'app/(dashboard)/dashboard/dashboard-client.tsx',
    figures: ['avgOrderValue', 'bestSellerMarginTitle', 'bestSellerRevenueTitle', 'compMarginPct', 'compMarginPctBound', 'compNetSales', 'compNetSalesBound', 'grossSalesComparison', 'grossSalesCurrent', 'marginBoundComparison', 'marginBoundCurrent', 'marginChartTooltip', 'marginComparison', 'marginCurrent', 'marginPct', 'marginPctBound', 'marginTooltipFormatter', 'netRevenue', 'netRevenueBound', 'netSales', 'netSalesBound', 'netSalesBoundComparison', 'netSalesBoundCurrent', 'netSalesComparison', 'netSalesCurrent', 'netSalesTooltipFormatter', 'profitCurrent', 'profitBoundCurrent', 'profitExcludedOrdersCurrent', 'profitExcludedNetSalesCurrent', 'profitExcludedNetSalesBoundCurrent'],
    treatment: 'basis-aware',
    reason:
      'Renders the KPI cards, both chart tooltips per bucket, the cash-bridge bars and (round 5) the Best Sellers rows with their bound markers. o3d-7jfq: every linear \u2264 now reads a three-valued marker from the producer \u2014 the booleans it derived them from could not express indeterminate.',
  },
  {
    file: 'app/(dashboard)/sales/[id]/so-detail-client.tsx',
    figures: ['margin', 'marginPct', 'profitMarginPercent', 'revenueBase'],
    treatment: 'refund-blind',
    reason:
      'ONE order’s margin, on the page that lists that order’s own refunds directly beneath it. The reader can see every credit that would move it, so a period-level bound would add nothing a scroll does not.',
  },
  {
    file: 'components/sales/order-cost-figures.tsx',
    figures: ['margin', 'marginPercent'],
    treatment: 'refund-blind',
    reason:
      'The order page’s header margin (so-detail-client.tsx), moved into its own component: same figure and reading. It is withheld while the order is partly shipped.',
  },
  {
    file: 'app/(dashboard)/sales/contacts/[id]/customer-detail-client.tsx',
    figures: ['annualTurnoverBase', 'annualTurnoverBound', 'totalTurnoverBase'],
    treatment: 'basis-aware',
    reason:
      'Customer turnover: invoiced orders only, VAT-inclusive, refunds netted per order in gross terms (customer-turnover.ts). Where a credit cannot be placed exactly a figure shows \u2264 or \u2248: all time via lifetimeValueUpperBound / lifetimeValueIndeterminate, each year via annualTurnoverBound from that year\u2019s orders.',
  },
  {
    file: 'app/(dashboard)/sales/so-list-client.tsx',
    figures: ['profit', 'profitMarginPercent'],
    treatment: 'refund-blind',
    reason:
      'Per-order margin column, same reading as the order detail page.',
  },
  {
    file: 'app/(dashboard)/sync/accounting-settings-fields.ts',
    figures: ['unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Unearned-revenue ACCOUNT CODE setting. A ledger account, not a figure.',
  },
  {
    file: 'app/(dashboard)/sync/xero-client.tsx',
    figures: ['revenue', 'totalRevenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'Daily-batch journal preview totals. Ledger postings, whose refund handling is the batch’s own reversal logic, not an analytics basis question.',
  },
  {
    file: 'app/actions/accounting-batch.ts',
    figures: ['totalRevenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'Daily-batch journal total. Ledger posting.',
  },
  {
    file: 'app/actions/company.ts',
    figures: ['margin'],
    treatment: 'not-refund-sensitive',
    reason:
      '`margin` appears only in inline CSS of a test email template.',
  },
  {
    file: 'app/actions/customers.ts',
    figures: ['annualTurnoverBase', 'annualTurnoverBound', 'revenueOrders', 'totalTurnoverBase', 'turnoverOrders'],
    treatment: 'basis-aware',
    reason:
      'Customer lifetime value and turnover count only invoiced orders (invoiced-revenue-basis.ts) and net each order\u2019s refunds through customer-turnover.ts, which subtracts only a credit on one proven basis and otherwise leaves the order total and sets lifetimeValueUpperBound so the screens show \u2264.',
  },
  {
    file: 'lib/domain/sales/customer-turnover.ts',
    figures: ['orderTurnoverBase', 'sumTurnover', 'turnover', 'weakestTurnoverBound'],
    treatment: 'basis-aware',
    reason:
      'The per-order turnover helper behind the customer figures, VAT-inclusive throughout: a GROSS credit comes off as it stands, a NET credit comes off as its gross equivalent from the sales line\u2019s STORED net and tax (never the current tax rate, which can be edited after the sale), and only when every credit line names a sales line with stored amounts and the lines add up to the credit, and anything else comes off nothing and flags the sum as an upper bound.',
  },
  {
    file: 'app/actions/dashboard.ts',
    figures: ['avgOrderValue', 'compMarginPct', 'compMarginPctBound', 'compNetSales', 'compNetSalesBound', 'grossSales', 'grossSalesComparison', 'grossSalesCurrent', 'marginBoundComparison', 'marginBoundCurrent', 'marginComparison', 'marginCurrent', 'marginPct', 'marginPctBound', 'marginPctOf', 'netRevenue', 'netRevenueBound', 'netSales', 'netSalesBound', 'netSalesBoundComparison', 'netSalesBoundCurrent', 'netSalesComparison', 'netSalesCurrent', 'profitCurrent', 'profitBoundCurrent', 'profitExcludedOrdersComparison', 'profitExcludedOrdersCurrent', 'profitExcludedNetSalesCurrent', 'profitExcludedNetSalesBoundCurrent'],
    treatment: 'basis-aware',
    reason:
      'KPIs, chart buckets and (round 5) Best Sellers all bucket refunds by stamped basis, subtract only NET, and publish a bound. o3d-7jfq: every bound comes from the unplaced credit\u2019s INTERVAL, recorded as each entry\u2019s positive part, so two opposite same-basis credits can no longer cancel into a \u2264.',
  },
  {
    file: 'lib/security/dashboard-cost-redaction.ts',
    figures: ['compMarginPct', 'compMarginPctBound', 'marginBoundComparison', 'marginBoundCurrent', 'marginComparison', 'marginCurrent', 'marginPct', 'marginPctBound', 'netRevenue', 'netRevenueBound', 'profitCurrent', 'profitBoundCurrent'],
    treatment: 'not-refund-sensitive',
    reason:
      'Computes nothing: it copies the dashboard action\u2019s already-built response through an allowlist and, for roles barred from cost data, overwrites the cost-derived figures (profit, margin and their bound markers) with zero and \u2018exact\u2019. netRevenue and netRevenueBound are passed through unchanged from the basis-aware dashboard action.',
  },
  {
    file: 'app/actions/forecasting.ts',
    figures: ['productsByRevenue', 'rankedRevenue', 'revenueByProduct', 'revenuePartIds', 'revenueRecipes', 'splitBundleRevenue', 'totalRevenue'],
    treatment: 'refund-blind',
    reason:
      'ABC classification ranks products by cumulative line revenue share, a bundle\'s revenue counted for its parts. A RANKING, not a published money figure; it exposes no revenue number to a reader.',
  },
  {
    file: 'lib/domain/inventory/bundle-demand.ts',
    figures: ['revenueByProduct', 'splitBundleRevenue'],
    treatment: 'refund-blind',
    reason:
      'Moves the line revenue of a bundle to its parts for the forecast ABC ranking above. It publishes no money figure.',
  },
  {
    file: 'app/actions/product-profitability.ts',
    figures: ['getProductProfitability', 'profit', 'profitExact', 'revenue', 'revenueExact', 'unitMargin', 'unitMarginPct', 'profitBound', 'profitExcludedOrders', 'profitRevenue', 'profitRevenueExact'],
    treatment: 'basis-aware',
    reason:
      'FY revenue/profit bucket refunds by basis and publish, per FY, the INTERVAL their complete-basis truth occupies \u2014 \u03a3 min(entry,0) to \u03a3 max(entry,0), taken at the entry, never a signed credit sum. o3d-la3n r2: the interval and not a verdict, because a browser-side filtered subtotal must ADD endpoints; and the amounts leave here UNROUNDED, because a subtotal of cent-rounded rows can breach the very relation the interval publishes (o3d-l4zz). The completeness boolean is no longer published: it was redundant with the interval and was one of the two inputs of the rule this branch removed.',
  },
  {
    file: 'app/actions/purchase-stats.ts',
    figures: ['netAmount'],
    treatment: 'basis-aware',
    reason:
      'Supplier aging net amount: consistent-net, with the return credit proved net rather than assumed.',
  },
  {
    file: 'app/actions/sales-stats.ts',
    figures: ['avgMarginPct', 'avgMarginPctBound', 'avgOrderValue', 'grossProfit', 'grossRevenue', 'marginPct', 'marginPctBound', 'netRevenue', 'netRevenueBound', 'netTotal', 'netTotalBasis', 'totalGrossProfit', 'totalGrossRevenue', 'totalNetRevenue', 'grossProfitBound', 'profitExcludedOrders', 'profitNetRevenue'],
    treatment: 'basis-aware',
    reason:
      'The original basis-aware producer; round 5 moved its period totals and margin bound onto unrounded aggregates. o3d-7jfq: it now PUBLISHES netRevenueBound for the three linear figures instead of leaving each consumer to re-derive it from two signed bucket columns.',
  },
  {
    file: 'lib/domain/sales/order-margin.ts',
    figures: ['orderMarginPercent', 'revenue'],
    treatment: 'refund-blind',
    reason:
      'The one per-order margin shown on the sales order list and page, on goods sales excluding VAT. Refunds are not taken off; the order page lists that order’s own refunds beneath it, and help-docs/sales.md says so.',
  },
  {
    file: 'app/actions/sales.ts',
    figures: ['orderNetTotalBase', 'profitMarginPercent', 'revenueDeferredBatchRef', 'revenueDeferredDate', 'unearnedRevenueAmount', 'withholdPartlyShippedMargin'],
    treatment: 'refund-blind',
    reason:
      'Per-order profitMarginPercent plus revenue-deferral ledger fields. Same reading as the order detail page.',
  },
  {
    file: 'lib/domain/accounting/partial-payment-removal-credit-note.ts',
    figures: ['netTotal', 'netTotalBase', 'orderNetTotalBase'],
    treatment: 'not-refund-sensitive',
    reason:
      'Plans the lines of the credit note IMS raises for a partly removed payment: it apportions the order\'s own net total over the invoice lines, and the credit note then goes through the ordinary refund path. It reads no refund total and reports no figure.',
  },
  {
    file: 'app/actions/xero-daily-batch.ts',
    figures: ['bRevenue', 'earlierRevenue', 'proportionalRevenue', 'revenue', 'revenueDeferredDate', 'revenueProportion', 'revenueRecognizedAmount', 'runningRevenue', 'totalRevenue', 'unearnedRevenueAmount', 'xero_unearned_revenue_account', 'revenueDeferralUnwoundAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Revenue deferral/recognition journal amounts. Ledger postings.',
  },
  {
    file: 'lib/connectors/xero/account-balances.ts',
    figures: ['xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Unearned-revenue account setting key, read to list the accounts whose trial-balance balance is stored. A ledger balance, not an IMS revenue figure.',
  },
  {
    file: 'lib/connectors/xero/tax-rate-list.ts',
    figures: ['revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      '`revenue` is the name of one of the five can-apply-to flags Xero returns for a tax rate (it may be applied to revenue accounts), a boolean on a tax-rate definition, not a figure.',
  },
  {
    file: 'lib/connectors/xero/tax-rate-store.ts',
    figures: ['canApplyToRevenue', 'revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'The same Xero can-apply-to flag, copied into the stored tax-rate list. A boolean on a tax-rate definition; no refund moves it.',
  },
  {
    file: 'lib/domain/accounting/eu-vat-credit-note.ts',
    figures: ['netAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      '`netAmount` is the net the refused (never posted) EU scheme credit-note row would have carried, written onto that row only so the operator sees what to post by hand on /sync. It is the refund itself, not an analytics figure: no report reads it and no refund moves it.',
  },
  {
    file: 'lib/domain/accounting/eu-vat-treatment.ts',
    figures: ['revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      '`revenue` is the Xero can-apply-to-revenue flag of a stored tax-rate row, read to prove the scheme posting type is a sales type; a boolean on a tax-rate definition, not a figure. The file builds a sales invoice for posting and moves no analytics figure; refunds do not touch it.',
  },
  {
    file: 'lib/reconciliation-pack/ims-readers.ts',
    figures: ['c_revenue', 'canApplyToRevenue', 'revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'The same Xero can-apply-to flag, read back from the stored tax-rate list to prove it is one complete read. A boolean, not a figure.',
  },
  {
    file: 'lib/reconciliation-pack/vat-set-identity.ts',
    figures: ['revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      '`revenue` is the Xero can-apply-to flag of a tax type (canApply.revenue: it may be applied to revenue accounts), read to decide whether a type is a sales type. A boolean on a tax-rate definition, not a figure; no refund moves it.',
  },
  {
    file: 'lib/tax/eu-vat-preflight.ts',
    figures: ['revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      '`revenue` is the Xero can-apply-to flag of a tax type (canApply.revenue: it may be applied to revenue accounts), read to require that a declared tax type is a sales type. A boolean on a tax-rate definition, not a figure; no refund moves it.',
  },
  {
    file: 'lib/connectors/xero/scheme-posting-drift.ts',
    figures: ['revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      '`revenue` is the Xero can-apply-to flag of a tax type (canApply.revenue), read to report a declared scheme posting type that cannot be applied to revenue accounts. A boolean on a tax-rate definition, not a figure; no refund moves it.',
  },
  {
    file: 'lib/reconciliation-pack/constants.ts',
    figures: ['xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Unearned-revenue account setting key, named so the reconciliation pack basis can read the configured code. No revenue figure is computed.',
  },
  {
    file: 'lib/connectors/xero/readiness-accounts.ts',
    figures: ['xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Unearned-revenue account setting key (the readiness list moved here from app/actions/xero-sync.ts, o3d-n2ci4).',
  },
  {
    file: 'app/api/export/analytics/route.ts',
    figures: ['avgOrderValue', 'avgOrderValueBound', 'grossProfit', 'grossProfitBound', 'grossRevenue', 'marginPct', 'marginPctBound', 'netAmount', 'netAmountExVat', 'netRevenue', 'netRevenueBound', 'netTotal', 'netTotalBasis'],
    treatment: 'basis-aware',
    reason:
      'Every bounded figure carries its OWN bound column beside it, because a file reader has no tooltip.',
  },
  {
    file: 'app/api/export/inventory-costing/route.ts',
    figures: ['getInventoryTurnoverReport', 'grossMarginBase', 'grossMarginBaseBound', 'grossMarginPct', 'grossMarginPctBound', 'revenueBase', 'revenueBaseBound', 'revenueCaptured', 'turnoverRatio'],
    treatment: 'basis-aware',
    reason:
      'COGS/turnover CSV. Every bounded figure carries its OWN bound column immediately right of it and the per-basis credit columns beside them, and the producer’s whole totals map travels as export metadata comment rows — a file reader has no tooltip, and a bound that exists only on the page is a disclosure the file reader never sees. o3d-rv4a r2: every bounded figure is rounded toward its bound, because a CSV column that rounds a bound the wrong way is the same defect as the page’s in a different skin. o3d-rv4a r5: the producer hands this route EXACT figures and exportFigure / exportTotal round each one once here, from full precision, to the file’s six decimals (money), four (qty) or two (margin %), toward the bound published beside it.',
  },
  {
    file: 'app/api/export/sales-analytics/route.ts',
    figures: ['grossProfitBase', 'grossProfitBaseBound', 'margin', 'marginPct', 'marginPctBound', 'netRevenue', 'netRevenueBase', 'netRevenueBaseBound', 'netRevenueBound', 'netRevenueExVatBase', 'netRevenueExVatBaseBound', 'revenue', 'revenueBase', 'revenueBaseBound', 'shareOfRevenuePct', 'shareOfRevenuePctBound', 'profitExcludedOrderCount'],
    treatment: 'basis-aware',
    reason:
      'Sales/customers/margin CSVs. Every net figure ships with its bound column and its per-basis credit columns beside it, and the producer’s basis notice travels as export metadata comment rows — a file reader has no tooltip.',
  },
  {
    file: 'lib/accounting.ts',
    figures: ['unearnedRevenueAccount', 'xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Unearned-revenue account resolution. Ledger account.',
  },
  {
    file: 'scripts/lib/woo-import-driver.ts',
    figures: ['revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'Not a figure: `revenue` is the Xero flag saying a tax type may be applied to revenue, set on the tax-rate list the WooCommerce import rehearsal stores in its throwaway database. The file computes and shows no revenue.',
  },
  {
    file: 'lib/domain/returns/goods-in-units.ts',
    figures: ['revenueDeferredDate'],
    treatment: 'not-refund-sensitive',
    reason:
      'Not a figure: `revenueDeferredDate` is a TIMESTAMP, read only to tell whether the daily batch will put a shipment in Cost of goods sold. No refund line moves it, and this file computes no revenue, profit or margin.',
  },
  {
    file: 'lib/domain/returns/case-refund-withdraw.ts',
    figures: ['revenueDeferredDate', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Publishes no figure: `unearnedRevenueAmount` is only written, raised by the amount the nightly batch had taken out of the deferral for a refund request that is now withdrawn, and `revenueDeferredDate` is a TIMESTAMP read only to refuse where the order would not be marked deferred. Nothing here nets, renders or exports revenue.',
  },
  {
    file: 'lib/cost-layers.ts',
    figures: ['revenueDeferredDate'],
    treatment: 'not-refund-sensitive',
    reason:
      'Not a figure: `revenueDeferredDate` is a TIMESTAMP marking that an order’s revenue recognition was deferred, and it appears in this file only inside the o3d-3zgy proof that the shipment-journal enqueue cannot race a hard delete. No refund line moves a date, and this file computes no revenue, profit or margin.',
  },
  {
    file: 'lib/connectors/woocommerce/sync/coupon-discount-backfill.ts',
    figures: ['margin', 'revenueDeferredBatchRef', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'o3d-y14 coupon double-count correction. It publishes no figure to any reader: `revenueDeferredBatchRef` and `unearnedRevenueAmount` are read only to REFUSE a correction on an order whose Group A1 deferral was already computed from the amount being changed, and `margin` is the English word in two doc comments about a cutoff decided by a narrow margin rather than an identifier. Nothing here nets, renders or exports revenue, so no refund basis applies.',
  },
  {
    file: 'lib/connectors/woocommerce/sync/coupon-discount-ledger-handoff.ts',
    figures: ['revenueDeferredBatchRef', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'o3d-y14 operator handoff describing what a corrected order needs doing to it in the accounting system. The two fields are quoted as EVIDENCE in that description — which batch staged the deferral and what it staged — never summed, netted or rendered as a report figure.',
  },
  {
    file: 'lib/connectors/xero/daily-sync.ts',
    figures: ['shippedRevenue', 'shippedRevenueOf', 'proportionalRevenue', 'revenue', 'revenueDeferredBatchRef', 'revenueDeferredDate', 'revenueProportion', 'revenueRecognizedAmount', 'runningRevenue', 'totalRevenueDeferred', 'groupRevenue', 'groupRevenueRaw', 'unearnedRevenueAmount', 'xero_unearned_revenue_account', 'revenueDeferralEventAt', 'revenueDeferralBasis', 'revenueDeferralUnwindOwedAt', 'revenueDeferralUnwindRef', 'revenueDeferralUnwoundAmount', 'revenueDeferralUnwindReason', 'revenueDeferralUnwindInvoiceId', 'revenueDeferralUnwoundAt', 'revenueRedeferralWithheldAt'],
    treatment: 'not-refund-sensitive',
    reason:
      'Revenue deferral/recognition journal amounts. Ledger postings (per event date).',
  },
  {
    file: 'lib/domain/sales/refund-unearned-hold.ts',
    figures: ['revenueDeferralUnwoundAmount', 'revenueRecognizedAmount', 'unearnedRevenueAccount', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Releases an unearned revenue reversal a refund parked: the open deferral (deferral less recognition less reversals taken) is the cap on one ledger journal, computed by the formula refund staging uses. A ledger posting, not a report figure; nothing here is summed, netted or rendered.',
  },
  {
    file: 'app/actions/accounting-journal-confirmation.ts',
    figures: ['unearnedRevenueAccount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Hands the configured unearned revenue account code to the release of a parked refund reversal. An account setting on a ledger posting, not a figure.',
  },
  {
    file: 'lib/domain/accounting/unbooked-orders.ts',
    figures: ['revenueDeferredDate', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Filters only: finds closed orders whose deferral the daily batch has not finished, so the product editor can refuse a stock tracking change. Neither field is read back, summed, netted or rendered.',
  },
  {
    file: 'lib/domain/sales/allocation-service.ts',
    figures: ['revenueDeferralBasis', 'revenueDeferralUnwindOwedAt', 'revenueDeferralUnwoundAmount', 'revenueDeferredDate', 'revenueDeferralUnwindInvoiceId'],
    treatment: 'not-refund-sensitive',
    reason:
      'Unpaid-invoice deferral: the cancel reads the deferral basis and its unwind markers only to tell that the invoice is gone, so the cancel needs no refund and A2\u2019s open debit is reversed. No revenue figure is computed, netted or rendered here.',
  },
  {
    file: 'lib/domain/settings/system-switches.ts',
    figures: ['xero_defer_unpaid_invoiced_revenue_enabled', 'xero_defer_unpaid_invoiced_revenue_enabled_at'],
    treatment: 'not-refund-sensitive',
    reason:
      'unpaid-invoice deferral: the registry entry (key, ADMIN, switch-on stamp) of the unpaid-invoice revenue deferral switch. A setting name, not a figure.',
  },
  {
    file: 'lib/domain/accounting/invoice-basis-deferral.ts',
    figures: ['revenueDeferralUnwindInvoiceId', 'revenueDeferralBasis', 'revenueDeferralEventAt', 'revenueDeferredDate', 'xero_defer_unpaid_invoiced_revenue_enabled', 'xero_defer_unpaid_invoiced_revenue_enabled_at', 'revenueDeferralUnwindOwedAt', 'revenueDeferralUnwoundAmount', 'revenueRedeferralWithheldAt', 'revenueRecognizedAmount', 'unearnedRevenueAmount', 'accounting_revenue_deferral_basis', 'accounting_revenue_deferral_unwind_invoice_id', 'accounting_revenue_deferral_unwind_owed_at', 'accounting_revenue_deferral_unwind_reason', 'accounting_revenue_deferral_unwound_amount', 'accounting_revenue_deferred_date'],
    treatment: 'not-refund-sensitive',
    reason:
      'unpaid-invoice deferral: decides WHETHER and FROM WHICH DAY Group A1 defers an unpaid order (the switch, its switch-on instant, the invoice proof and the anchor day). It also reckons the deferral still OPEN in Unearned Revenue (stored deferral less shipment recognition, each refund\u2019s recorded reversal and any unwind) to unwind it when the invoice is deleted or voided; that is a ledger posting amount that already nets refunds by their recorded reversal, never a report figure.',
  },
  {
    file: 'lib/connectors/xero/payment-poller.ts',
    figures: ['revenueDeferredDate', 'revenueDeferralBasis', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Ledger deferral date.',
  },
  {
    file: 'lib/connectors/xero/settings.ts',
    figures: ['xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Account setting key.',
  },
  {
    file: 'lib/domain/accounting/daily-batch-discount-fence.ts',
    figures: ['shippedRevenue', 'assertRevenueDeferralsUnchanged', 'revenueBearingLines', 'revenueDeferralAmount', 'revenueDeferralGrossAmount', 'revenueDeferredBatchRef', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'o3d-y14 Group A1 fence. It re-derives each order’s deferral under the batch’s own row locks purely to COMPARE it with the figure the unlocked read produced, and refuses the group on a disagreement — the amount is never published, and the only thing it can cause is that no journal is staged at all. The deferral figure it re-derives is the ledger posting already declared under xero/daily-sync.ts. revenueDeferralGrossAmount is the same arithmetic before refunds: the paid-day journal amount, deliberately refund-blind because each pre-batch refund is posted as its own dated adjustment. revenueBearingLines picks the lines a shipment\'s deferred share is apportioned over (gift card lines are money owed, not revenue); it reads no refund.',
  },
  {
    file: 'lib/domain/accounting/no-shipment-release.ts',
    figures: ['revenueDeferralUnwindOwedAt', 'revenueDeferredDate', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Selects the completed orders with nothing to ship that still hold a deferral, so the batch records their release row. It publishes no figure: Group B computes the amount, net of refund reversals, as for any shipment (declared under xero/daily-sync.ts).',
  },
  {
    file: 'lib/domain/accounting/daily-batch-group-b-lock.ts',
    figures: ['revenueDeferredDate', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'o3d-c08y r2. It carries Group B’s SELECTION clause (of which revenueDeferredDate is one condition) and locks the cost layers the window references, so the batch can re-read its figures under the lock. It computes no figure and publishes none (`unearnedRevenueAmount` is only tested for being there, to say which pass takes a shipment) — the only thing it can cause is that a window is refused and retried next run. The figures Group B then posts are the ledger postings already declared under xero/daily-sync.ts.',
  },
  {
    file: 'lib/domain/accounting/daily-batch-preview.ts',
    figures: ['revenueDeferredDate', 'totalRevenue', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Ledger posting preview. `unearnedRevenueAmount` is only a selection condition (not yet deferred), the same as the batch applies.',
  },
  {
    file: 'lib/domain/accounting/pre-cutoff-row-exit.ts',
    figures: ['revenueDeferredBatchRef'],
    treatment: 'not-refund-sensitive',
    reason:
      'Operator exit for a queued accounting row created before the writer-side cut-off. `revenueDeferredBatchRef` is read only to find the batch\u2019s own deferral rows by reference; no amount is read, netted or written.',
  },
  {
    file: 'lib/domain/accounting/daily-batch-reference.ts',
    figures: ['revenueDeferredBatchRef'],
    treatment: 'not-refund-sensitive',
    reason:
      'Batch reference string.',
  },
  {
    file: 'lib/domain/accounting/deferred-trueup.ts',
    figures: ['unearnedRevenueAccount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Deferred-revenue true-up posting. It moves a ledger balance, not a report figure; no refund basis question arises.',
  },
  {
    file: 'lib/domain/accounting/discount-restatement.ts',
    figures: ['revenueDeferredBatchRef'],
    treatment: 'not-refund-sensitive',
    reason:
      'o3d-y14 restatement record — the persisted basis saying an order’s discount was rewritten after its invoice posted. `revenueDeferredBatchRef` is stored as part of that provenance so a later reader knows which batch had already consumed the old figure. Provenance, not a money figure; no refund can move it.',
  },
  {
    file: 'lib/domain/accounting/invariants.ts',
    figures: ['postedRevenue', 'recognizedRevenueTotal', 'revenueDeferredBatchRef', 'revenueDeferredDate', 'revenueRecognizedAmount', 'revenue_posted_without_payment', 'sales_order_inventory_allocated_without_revenue_deferral', 'sales_order_recognized_revenue_deferral_mismatch', 'sales_order_revenue_deferral_missing_amount', 'sales_order_revenue_deferral_without_sync_evidence', 'shipment_posted_missing_revenue_amount', 'unearnedRevenueAmount', 'revenueDeferralBasis', 'revenueDeferralUnwindOwedAt', 'revenueDeferralUnwindReason', 'revenueDeferralUnwoundAmount', 'sales_order_deferred_revenue_stranded', 'strandedDeferredRevenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'Ledger invariant codes and amounts.',
  },
  {
    file: 'lib/domain/accounting/reconciliation.ts',
    figures: ['revenueDeferredBatchRef', 'revenueDeferredDate', 'source_order_revenue_deferral_without_event', 'revenueRecognizedAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Ledger reconciliation codes.',
  },
  {
    file: 'lib/domain/accounting/revenue-recognition.ts',
    figures: ['proportionalRevenue', 'recognizeShipmentRevenue', 'runningRevenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'Shipment revenue recognition posting.',
  },
  {
    file: 'lib/domain/accounting/revenue-deferral-state.ts',
    figures: ['revenueDeferredDate', 'unearnedRevenueAmount', 'wasRevenueDeferred'],
    treatment: 'not-refund-sensitive',
    reason: 'Answers only whether Group A1 ever deferred the order (its date, or the amount a full refund leaves behind); reports no revenue figure.',
  },
  {
    file: 'lib/domain/accounting/reversal-handling.ts',
    figures: ['revenueDeferredDate', 'revenueDeferralBasis', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Reversal of a posted revenue-deferral journal. A ledger operation, not a published figure.',
  },
  {
    file: 'lib/domain/inventory/cogs-bundle-loader.ts',
    figures: ['bundleLineRevenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'The invoiced value of a bundle line earned by the period\u2019s dispatches, before any credit. The COGS report that calls it subtracts the line\u2019s credit, split over the same components, and takes refunded units off the quantity it is prorated over.',
  },
  {
    file: 'scripts/compare-purchase-and-cogs-reports.ts',
    figures: ['grossMarginBase', 'margin', 'revenue', 'revenueBase'],
    treatment: 'not-refund-sensitive',
    reason: 'A read-only operator script that prints the COGS report\u2019s own revenue and gross margin, old beside new; it computes neither.',
  },
  {
    file: 'lib/domain/inventory/inventory-costing-reports.ts',
    figures: ['aggregateInventoryTurnoverRows', 'aggregateInventoryTurnoverTotalAverage', 'assertInventoryTurnoverSourceLimit', 'byRevenueKey', 'emptyInventoryTurnoverReportForSourceLimit', 'exactRevenueByOrderProduct', 'getInventoryTurnoverReport', 'grossMarginBase', 'grossMarginBaseBound', 'grossMarginPct', 'grossMarginPctBound', 'groupCountByRevenueKey', 'groupRevenue', 'isInventoryTurnoverGroupBy', 'lineRevenueByKey', 'loadRevenueByOrderProduct', 'netRevenue', 'qtyByRevenueKey', 'reportRevenueKeys', 'resolveCogsRevenueKeys', 'resolvedRevenue', 'revenue', 'bundleRevenue', 'revenueShares', 'revenueBase', 'revenueBaseBound', 'revenueByOrderProduct', 'revenueCaptured', 'revenueCapturedRows', 'revenueKey', 'cogsBaseWithRevenue', 'cogsRevenueDenominatorQty', 'cogsWithRevenue', 'revenueQty', 'turnover', 'turnoverGroupMetas', 'turnoverRatio', 'unkeyedRevenue'],
    treatment: 'basis-aware',
    reason:
      'COGS report revenue/gross margin and the turnover report. o3d-rv4a: refund lines are loaded with their parent refund’s totalsBasis and attributed through the SAME line-linked and order:product keys the revenue uses, split across groups by the same quantity share; only the NET bucket is subtracted, the gross and unproven buckets are published beside the figures, and the totals classify from the unrounded credit INTERVAL carried up from the rows rather than from their published signed, rounded columns (o3d-la3n). o3d-rv4a r2 fixed the scope and the arithmetic of that bound: EVERY refund of the period is loaded through the shared refundLinesInPeriodWhere (round 1 restricted it to the window’s own order ids and so published exact revenue over a period with a credit note missing from it), the report’s product filter is applied separately by cogsRefundLineInProductScope so a filtered-out sibling product cannot pollute the totals, the period AMOUNTS are summed unrounded (round 1 rebuilt them from the rows’ six-decimal strings, putting the advertised ceiling below the truth). o3d-rv4a r5 (Codex round 5 HIGH): nothing is rounded here at all. Quantity shares stay quotients and every published figure is an ExactFigure, rounded once by the page or the CSV; revenueByOrderProduct and the credit amounts (revenue, exactRevenueByOrderProduct, ExactCredit) are summed exactly, because Prisma.Decimal arithmetic rounds at twenty significant digits. The credit is held exactly too (ExactCredit, with the per-bucket positive parts), and every verdict — each row’s linear and margin-% bound and the totals’ bound — is decided from exact figures by netLinearFigureBoundExact / marginFigureBoundExact (independent review of r5, H1: a Decimal-scaled credit made an exactly-zero case-3 difference non-zero). Turnover is COGS over average inventory value and no refund line moves either input. cogsRevenueDenominatorQty is the quantity a line\u2019s revenue is prorated over for the dispatch share (ordered less refunded, never below shipped); it is a quantity, not a money figure, and exists so a refunded-before-dispatch unit is taken off the line once (by the denominator) rather than twice, which keeps the net revenue the surface publishes correct. groupCountByRevenueKey is a count of groups, not a money figure: a line with no dispatched quantity has its revenue and its credit split by it, equally and on the same denominator.',
  },
  {
    file: 'lib/domain/inventory/inventory-health-reports.ts',
    figures: ['revenueBase'],
    treatment: 'refund-blind',
    reason:
      'revenueBase is a caller-supplied attribution input for dead-stock/health grouping; it is not published as a money figure by any report row.',
  },
  {
    file: 'lib/domain/inventory/velocity.ts',
    figures: ['calculateInventoryTurnover', 'revenue', 'revenueBase', 'turnoverRatio'],
    treatment: 'refund-blind',
    reason:
      'revenueBase is a per-sale velocity input used for ABC value ranking; turnover is COGS-based. No revenue figure is published.',
  },
  {
    file: 'lib/domain/sales/order-delete-guard.ts',
    figures: ['revenueDeferredBatchRef', 'revenueDeferredDate'],
    treatment: 'not-refund-sensitive',
    reason:
      'Ledger deferral fields read as a delete precondition.',
  },
  {
    file: 'lib/domain/sales/refund-basis-analytics.ts',
    figures: ['margin', 'marginFigureBound', 'marginFigureBoundDecimal', 'marginFigureBoundExact', 'netRevenue', 'netTotal'],
    treatment: 'basis-aware',
    reason:
      'The classifier every basis-aware surface reads. Establishes the basis and the bound; converts nothing.',
  },
  {
    file: 'lib/domain/sales/refund-basis-audit.ts',
    figures: ['orderNetTotal'],
    treatment: 'basis-aware',
    reason:
      'Proves a stored refund’s basis from its linked-line evidence. This is where a stamp comes from.',
  },
  {
    file: 'lib/domain/sales/refund-service.ts',
    figures: ['aUnitRevenue', 'assignedRevenue', 'bUnitRevenue', 'lineDrivenRevenue', 'margin', 'nonQtyRevenue', 'refundRevenue', 'revenue', 'revenueDeferredBatchRef', 'revenueDeferredDate', 'revenueRecognizedAmount', 'shippedQtyRevenue', 'shippedRevenue', 'toNetRevenue', 'unearnedRevenueAccount', 'unearnedRevenueAmount', 'unitRevenue', 'unshippedQtyRevenue', 'unshippedRevenue', 'revenueDeferralEventAt', 'revenueDeferralBasis', 'revenueDeferralUnwoundAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'The refund WRITER. It creates the rows the reports classify; it publishes no report figure. `margin` is the word in the comment where an adopting refund (returned stock the warehouse had already restocked) says IMS posts nothing for the margin and raises an owed-posting record for a person: it names a ledger reclass, not a rendered or netted margin figure.',
  },
  {
    file: 'lib/domain/sales/refund-held-entries.ts',
    figures: ['revenueDeferralBasis', 'revenueDeferralEventAt', 'revenueDeferredBatchRef', 'revenueDeferredDate'],
    treatment: 'not-refund-sensitive',
    reason:
      'Names the order marks a waiting refund saves before a full refund clears them, so they can be put back. Dates and batch references, not a figure.',
  },
  {
    file: 'lib/domain/sales/refund-settlement.ts',
    figures: ['unearnedRevenueAccount', 'unearnedRevenueAmount'],
    treatment: 'not-refund-sensitive',
    reason:
      'Sizes the one ledger journal (Unearned Revenue to Sales) of a refund paid a different amount from the one asked, capped at the deferral still open. A ledger posting, not a report figure.',
  },
  {
    file: 'lib/domain/sales/refund-unearned-remainder.ts',
    figures: ['lineDrivenRevenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'Pure helper for the refund WRITER: it decides how much of the order\u2019s deferred (unearned) revenue one refund\u2019s UNEARNED_REV_REVERSAL journal takes out of the unearned account. `lineDrivenRevenue` is an input to that ledger amount (the refund\u2019s own unshipped-quantity and non-quantity line value), never summed, netted or rendered as a report figure; no analytics reader consumes it.',
  },
  {
    file: 'lib/domain/sales/sales-fulfillment-analytics.ts',
    figures: ['emptyMarginGroup', 'getMarginAnalyticsReport', 'grossProfit', 'grossProfitBase', 'grossProfitBaseBound', 'marginCogsBucket', 'marginPct', 'marginPctBound', 'marginRefundLines', 'netRevenue', 'netRevenueBase', 'netRevenueBaseBound', 'totalNetRevenue', 'netRevenueBound', 'netRevenueByGroup', 'netRevenueByKey', 'netRevenueExVat', 'netRevenueExVatBase', 'netRevenueExVatBaseBound', 'revenue', 'revenueBase', 'revenueBaseBound', 'revenueDecimal', 'revenueExVat', 'shareOfRevenuePct', 'shareOfRevenuePctBound', 'totalGrossProfit', 'totalRevenue', 'unitRevenue', 'profitCredits', 'profitExcludedOrderCount', 'profitExcludedOrders', 'profitOrderIds', 'capturedProfitCredits', 'totalMarginPctBound', 'totalNetRevenueBound', 'totalsNetRevenueBound'],
    treatment: 'basis-aware',
    reason:
      'o3d-kyey fixed what round 5 had only declared. Sales, Customer Mix and Gross Margin now load the period’s credit, bucket it by its stamped basis, subtract only the bucket that is the same unit as the figure, publish the rest beside it, and mark each figure exact / ≤ / ? — ratios by their own case analysis, never from the linear flag. Customer Mix’s gross profit also moved onto the EX-VAT revenue (COGS is ex-tax) and is WITHHELD where no cost was posted.',
  },
  {
    file: 'lib/domain/customer-documents/render.ts',
    figures: ['margins'],
    treatment: 'not-refund-sensitive',
    reason:
      'PDF page margins — a layout inset, not a money figure.',
  },
  {
    file: 'lib/pdf.ts',
    figures: ['margins'],
    treatment: 'not-refund-sensitive',
    reason:
      'PDF page margins — a layout inset, not a money figure.',
  },
  {
    file: 'lib/tax/purchase-tax-import.ts',
    figures: ['canApplyToRevenue', 'revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'The same Xero can-apply-to-revenue flag, read from the stored tax-rate list to decide whether a Xero tax type may be mirrored as a sales rate. A boolean on a tax-rate definition; no refund moves it.',
  },
  {
    file: 'lib/tax/tax-rekey.ts',
    figures: ['revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'Reads the same Xero can-apply-to-revenue flag from the stored tax-rate list to check that a live tax type is allowed on the side an IMS rate is used for before re-keying the rate. A boolean on a tax-rate definition; no refund moves it.',
  },
  {
    file: 'lib/tax/vat-difference-report.ts',
    figures: ['revenue'],
    treatment: 'not-refund-sensitive',
    reason:
      'Reads the same Xero can-apply-to-revenue flag from the stored tax-rate list to check that a rate is used only on a side its Xero type allows. A boolean on a tax-rate definition, reported as text in a difference row; no refund moves it.',
  },
  {
    file: 'scripts/shadow-reader-census.ts',
    figures: ['accounting_revenue_deferred_batch_ref', 'accounting_revenue_deferred_date', 'revenueDeferredBatchRef', 'revenueDeferredDate'],
    treatment: 'not-refund-sensitive',
    reason:
      'A static scan that LISTS the order columns the daily batch stamps (as strings, to find the code that reads them) and publishes no figure: it computes, nets and renders nothing, so no refund basis applies.',
  },
  {
    file: 'scripts/backfill-wc-coupon-order-discount.ts',
    figures: ['revenueDeferredBatchRef'],
    treatment: 'not-refund-sensitive',
    reason:
      'o3d-y14 backfill CLI. It reports which orders it would correct and which it refuses; `revenueDeferredBatchRef` appears only as the refusal evidence for an order whose Group A1 deferral already consumed the pre-correction discount. The script computes no revenue, profit or margin.',
  },
  {
    file: 'scripts/commerce-accounting-e2e-fixture.ts',
    figures: ['revenueBase', 'revenueDeferred', 'revenueDeferredDate', 'revenueRecognizedAmount', 'unearnedRevenueAmount', 'xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Test fixture seeding ledger fields.',
  },
  {
    file: 'scripts/generate-xero-demo-template.ts',
    figures: ['xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Demo template generator.',
  },
  {
    file: 'scripts/landed-cost-e2e-fixture.ts',
    figures: ['revenueDeferredDate', 'revenueRecognizedAmount', 'unearnedRevenueAmount', 'xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Test fixture seeding ledger fields.',
  },
  {
    file: 'scripts/repro-scjz68.ts',
    figures: ['revenueDeferredDate', 'revenueRecognizedAmount', 'unearnedRevenueAmount', 'xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Reproduction script seeding ledger fields.',
  },
  {
    file: 'scripts/xero-daily-batch-refund-fixture.ts',
    figures: ['revenueDeferredDate', 'revenueRecognizedAmount', 'shipmentRevenueRecognizedAmount', 'unearnedRevenueAmount', 'xero_unearned_revenue_account'],
    treatment: 'not-refund-sensitive',
    reason:
      'Test fixture seeding ledger fields.',
  },
  {
    file: 'app/(dashboard)/purchase-orders/[id]/page.tsx',
    figures: ['showMargin'],
    treatment: 'not-refund-sensitive',
    reason:
      'Passes the permission flag that shows the PO margin column. Purchase-order line margin preview (o3d-ywzag): compares the product list price with the entered PO unit cost for a line being bought. It is a per-unit price-versus-cost estimate on a purchase, not a sales figure, so refunds of past sales do not enter it.',
  },
  {
    file: 'app/(dashboard)/purchase-orders/[id]/po-detail-client.tsx',
    figures: ['margin', 'marginOverrideNote', 'showMargin'],
    treatment: 'not-refund-sensitive',
    reason:
      'Passes the permission flag that shows the PO margin column. Purchase-order line margin preview (o3d-ywzag): compares the product list price with the entered PO unit cost for a line being bought. It is a per-unit price-versus-cost estimate on a purchase, not a sales figure, so refunds of past sales do not enter it.',
  },
  {
    file: 'app/(dashboard)/purchase-orders/page.tsx',
    figures: ['showMargin'],
    treatment: 'not-refund-sensitive',
    reason:
      'Passes the permission flag that shows the PO margin column. Purchase-order line margin preview (o3d-ywzag): compares the product list price with the entered PO unit cost for a line being bought. It is a per-unit price-versus-cost estimate on a purchase, not a sales figure, so refunds of past sales do not enter it.',
  },
  {
    file: 'app/(dashboard)/purchase-orders/po-form.tsx',
    figures: ['margin', 'marginAmount', 'marginByKey', 'marginOverrideNote', 'marginPct', 'marginRequestKey', 'showMargin'],
    treatment: 'not-refund-sensitive',
    reason:
      'Renders the PO margin column and order margin box. Purchase-order line margin preview (o3d-ywzag): compares the product list price with the entered PO unit cost for a line being bought. It is a per-unit price-versus-cost estimate on a purchase, not a sales figure, so refunds of past sales do not enter it.',
  },
  {
    file: 'app/(dashboard)/purchase-orders/po-page-client.tsx',
    figures: ['showMargin'],
    treatment: 'not-refund-sensitive',
    reason:
      'Passes the permission flag that shows the PO margin column. Purchase-order line margin preview (o3d-ywzag): compares the product list price with the entered PO unit cost for a line being bought. It is a per-unit price-versus-cost estimate on a purchase, not a sales figure, so refunds of past sales do not enter it.',
  },
  {
    file: 'app/actions/purchase-order-margin.ts',
    figures: ['previewPoLineMargins'],
    treatment: 'not-refund-sensitive',
    reason:
      'Server action computing the PO margin preview. Purchase-order line margin preview (o3d-ywzag): compares the product list price with the entered PO unit cost for a line being bought. It is a per-unit price-versus-cost estimate on a purchase, not a sales figure, so refunds of past sales do not enter it.',
  },
  {
    file: 'app/actions/po-margin-threshold.ts',
    figures: ['getPoMarginThresholdSettings', 'listCategoriesForMarginOverride', 'margin', 'savePoMarginThresholdSettings', 'searchProductsForMarginOverride'],
    treatment: 'not-refund-sensitive',
    reason:
      'Settings actions that read and write the minimum margin percentages; `margin` is the word in names and comments, nothing is computed from sales. Purchase-order minimum gross margin (o3d-hqvrp.380): compares the entered cost of a purchase line with the product list price ex-VAT against a configured minimum percentage. It is a forward-looking per-unit price-versus-cost check on a purchase being placed, not a sales figure, so refunds of past sales cannot enter it.',
  },
  {
    file: 'app/actions/purchase-orders.ts',
    figures: ['amendMarginRows', 'enforceMargin', 'margin', 'marginCtx', 'marginOverride', 'marginOverrideNote', 'netTotal'],
    treatment: 'not-refund-sensitive',
    reason:
      'Calls the server-side guard when a purchase order is created, edited or placed and carries the override note. Also `netTotal`: the net amount of a SUPPLIER credit note under the reverse-charge plan (converted to base for the transit posting), a purchase-side ledger amount that customer refunds of past sales never enter. Purchase-order minimum gross margin (o3d-hqvrp.380): compares the entered cost of a purchase line with the product list price ex-VAT against a configured minimum percentage. It is a forward-looking per-unit price-versus-cost check on a purchase being placed, not a sales figure, so refunds of past sales cannot enter it.',
  },
  {
    file: 'lib/domain/purchasing/margin-threshold-constants.ts',
    figures: ['marginBlockMessageForDisplay'],
    treatment: 'not-refund-sensitive',
    reason:
      'Operator wording for the block refusal. Purchase-order minimum gross margin (o3d-hqvrp.380): compares the entered cost of a purchase line with the product list price ex-VAT against a configured minimum percentage. It is a forward-looking per-unit price-versus-cost check on a purchase being placed, not a sales figure, so refunds of past sales cannot enter it.',
  },
  {
    file: 'lib/domain/purchasing/margin-threshold-guard.ts',
    figures: ['loadMarginGuardContext', 'margin', 'marginPct', 'margin_override', 'recordMarginOverride', 'loadMarginGuardContextUnderLock'],
    treatment: 'not-refund-sensitive',
    reason:
      'Server-side enforcement: recomputes each line margin from the stored cost and records an accepted override on the order. Purchase-order minimum gross margin (o3d-hqvrp.380): compares the entered cost of a purchase line with the product list price ex-VAT against a configured minimum percentage. It is a forward-looking per-unit price-versus-cost check on a purchase being placed, not a sales figure, so refunds of past sales cannot enter it.',
  },
  {
    file: 'lib/domain/purchasing/margin-threshold.ts',
    figures: ['hasAnyMarginThreshold', 'margin', 'marginPct', 'normaliseMinMarginPct', 'parseMarginThresholdSettings', 'po_min_margin_threshold', 'resolveMinimumMarginPct', 'validateMarginThresholdInput'],
    treatment: 'not-refund-sensitive',
    reason:
      'Pure Decimal resolution of the applicable minimum (product, parent product, category, global) and the warn or block decision. Purchase-order minimum gross margin (o3d-hqvrp.380): compares the entered cost of a purchase line with the product list price ex-VAT against a configured minimum percentage. It is a forward-looking per-unit price-versus-cost check on a purchase being placed, not a sales figure, so refunds of past sales cannot enter it.',
  },
  {
    file: 'components/settings/po-margin-threshold.tsx',
    figures: ['poMarginMode'],
    treatment: 'not-refund-sensitive',
    reason:
      'Settings screen for the minimum margin; `poMarginMode` is a radio group name. Purchase-order minimum gross margin (o3d-hqvrp.380): compares the entered cost of a purchase line with the product list price ex-VAT against a configured minimum percentage. It is a forward-looking per-unit price-versus-cost check on a purchase being placed, not a sales figure, so refunds of past sales cannot enter it.',
  },
  {
    file: 'lib/domain/purchasing/line-margin.ts',
    figures: ['computeLineMargin', 'computePoMarginTotal', 'margin', 'marginAmount', 'marginPct'],
    treatment: 'not-refund-sensitive',
    reason:
      'Pure margin computation for the PO preview. Purchase-order line margin preview (o3d-ywzag): compares the product list price with the entered PO unit cost for a line being bought. It is a per-unit price-versus-cost estimate on a purchase, not a sales figure, so refunds of past sales do not enter it.',
  },
  {
    file: 'lib/domain/purchasing/supplier-credit-note.ts',
    figures: ['netTotal'],
    treatment: 'not-refund-sensitive',
    reason:
      '`netTotal` is the sum of the net lines of a supplier credit note split into reverse-charge net/VAT for the Xero posting. A purchase-side posting amount, not a sales revenue figure; no customer refund moves it.',
  },
  {
    file: 'app/(dashboard)/analytics/reorder/page.tsx',
    figures: ['forecastMargin', 'forecastMarginUnavailable', 'margin'],
    treatment: 'not-refund-sensitive',
    reason:
      "Renders the two forecast columns (base-currency estimate, or the word unavailable with its reason where there is no cost history or usable price). Reorder Planning forecast sales and forecast margin: forward-looking ESTIMATES of what a product's forecast demand over the weeks of supply would earn at its list price ex-VAT less its current unit cost. They are not booked sales: no order, invoice or credit note is read, so a refund of a past sale cannot enter them. ",
  },
  {
    file: 'app/api/export/replenishment/route.ts',
    figures: ['forecastMargin'],
    treatment: 'not-refund-sensitive',
    reason:
      "CSV export of the forecast columns, appended last so the existing column contract is unchanged. Reorder Planning forecast sales and forecast margin: forward-looking ESTIMATES of what a product's forecast demand over the weeks of supply would earn at its list price ex-VAT less its current unit cost. They are not booked sales: no order, invoice or credit note is read, so a refund of a past sale cannot enter them. ",
  },
  {
    file: 'lib/domain/inventory/reorder-forecast-money.ts',
    figures: ['forecastMargin', 'forecastMarginUnavailable'],
    treatment: 'not-refund-sensitive',
    reason:
      "Pure Decimal computation of the estimates. Reorder Planning forecast sales and forecast margin: forward-looking ESTIMATES of what a product's forecast demand over the weeks of supply would earn at its list price ex-VAT less its current unit cost. They are not booked sales: no order, invoice or credit note is read, so a refund of a past sale cannot enter them. ",
  },
  {
    file: 'lib/domain/inventory/replenishment-reports.ts',
    figures: ['forecastMargin', 'forecastMarginUnavailable'],
    treatment: 'not-refund-sensitive',
    reason:
      "Attaches the estimates to the report rows, for the page and the CSV only. Reorder Planning forecast sales and forecast margin: forward-looking ESTIMATES of what a product's forecast demand over the weeks of supply would earn at its list price ex-VAT less its current unit cost. They are not booked sales: no order, invoice or credit note is read, so a refund of a past sale cannot enter them. ",
  },
]

/** Look a file up. Used by the coverage test and useful from a REPL when triaging a red run. */
export function refundFigureSurface(file: string): RefundFigureSurface | undefined {
  return REFUND_FIGURE_SURFACES.find((surface) => surface.file === file)
}
