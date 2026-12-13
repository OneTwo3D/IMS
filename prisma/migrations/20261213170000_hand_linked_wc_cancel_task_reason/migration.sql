-- Additive: one new operator-task reason, appended. A hand-linked order that WooCommerce cancelled or withdrew after it may already be in the warehouse
-- gets its own heading (it was filed under CANCEL_NOTICE, "Cancel not honoured by the warehouse", which wrongly implies IMS sent a cancel).
ALTER TYPE "WmsOperatorTaskReason" ADD VALUE 'HAND_LINKED_WC_CANCEL';
