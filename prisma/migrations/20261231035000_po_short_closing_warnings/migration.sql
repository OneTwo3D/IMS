-- expand-only
-- What a closing told the person to check, kept so a repeat of the request after a lost answer says it again.
ALTER TABLE "po_line_short_closings" ADD COLUMN "warnings" TEXT[] DEFAULT ARRAY[]::TEXT[];
