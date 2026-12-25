-- expand-only
-- The operator task for a scanned return holding units the order does not account for.
ALTER TYPE "WmsOperatorTaskReason" ADD VALUE IF NOT EXISTS 'SCANNED_RETURN_EXTRA';
