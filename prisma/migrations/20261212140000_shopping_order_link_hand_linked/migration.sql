-- shopping_order_links.handLinked: marks a storefront link an operator made by hand (Sync > Exceptions "Link hand-made order") so every import route
-- skips that order. ADDITIVE ONLY: one NOT NULL column with a constant default (no table rewrite). No backfill: every existing link is an imported one.
ALTER TABLE "shopping_order_links" ADD COLUMN "handLinked" BOOLEAN NOT NULL DEFAULT false;
