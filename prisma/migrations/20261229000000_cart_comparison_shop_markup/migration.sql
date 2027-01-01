-- expand-only
-- The shop's currency markup each comparison was judged against, shown beside the surcharge on the report.
ALTER TABLE "cart_comparison_results" ADD COLUMN "shopMarkup" TEXT;
