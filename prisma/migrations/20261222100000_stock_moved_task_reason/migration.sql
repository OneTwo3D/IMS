-- expand-only
-- Operator task raised when a warehouse transfer takes reserved units of an order the warehouse already holds.
ALTER TYPE "WmsOperatorTaskReason" ADD VALUE 'STOCK_MOVED';
