-- expand-only
-- Additive: one new operator-task reason, appended. A WooCommerce refund with returned quantities found no active default return warehouse, so
-- nothing was restocked and no shipped cost of goods sold was reversed: a person books the units in by hand once a return warehouse is set.
ALTER TYPE "WmsOperatorTaskReason" ADD VALUE 'REFUND_NO_RETURN_WAREHOUSE';
