-- expand-only
-- Return cases: five new tables, and nullable columns on the refund and its lines. Nothing existing changes.
-- CreateEnum
CREATE TYPE "ReturnCaseKind" AS ENUM ('RETURN', 'WITHDRAWAL', 'REFUND_ONLY', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ReturnCaseSource" AS ENUM ('SUPPORT', 'WEBSHOP', 'SHOP_WITHDRAWAL', 'SHOP_CANCEL', 'SCANNER', 'SHOP_REFUND');

-- CreateEnum
CREATE TYPE "ReturnCaseStage" AS ENUM ('TO_DECIDE', 'STOPPING', 'REFUND_DUE', 'WAITING_GOODS', 'CLOSED');

-- CreateEnum
CREATE TYPE "ReturnCaseOutcome" AS ENUM ('REFUNDED', 'REJECTED', 'WITHDRAWN_BY_CUSTOMER', 'REPLACED', 'NOT_CHARGED', 'NO_REFUND');

-- CreateEnum
CREATE TYPE "ReturnCaseWindowState" AS ENUM ('OPEN', 'CLOSED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ReturnCaseRoute" AS ENUM ('CANCEL', 'RETURN');

-- CreateEnum
CREATE TYPE "ReturnCaseAmountKind" AS ENUM ('SHIPPING', 'FEE', 'GOODWILL');

-- AlterTable
ALTER TABLE "sales_order_refunds" ADD COLUMN     "returnCaseId" TEXT;

-- AlterTable
ALTER TABLE "sales_order_refund_lines" ADD COLUMN     "paidForQty" DECIMAL(12,4),
ADD COLUMN     "returnCaseLineId" TEXT;

-- CreateTable
CREATE TABLE "return_cases" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "kind" "ReturnCaseKind" NOT NULL,
    "source" "ReturnCaseSource" NOT NULL,
    "stage" "ReturnCaseStage" NOT NULL DEFAULT 'TO_DECIDE',
    "outcome" "ReturnCaseOutcome",
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "windowState" "ReturnCaseWindowState",
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "rmaIssuedAt" TIMESTAMP(3),
    "refundDueAt" TIMESTAMP(3),
    "proofOfSendingAt" TIMESTAMP(3),
    "customerNote" TEXT,
    "staffNote" TEXT,
    "customerReason" TEXT,
    "replacementOrderId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "requestFingerprint" TEXT NOT NULL,
    "externalRequestKey" TEXT,
    "holdSetAt" TIMESTAMP(3),
    "holdReleasedAt" TIMESTAMP(3),
    "statusBeforeHold" "SalesOrderStatus",
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "return_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "return_case_lines" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "salesOrderLineId" TEXT NOT NULL,
    "componentProductId" TEXT,
    "reasonId" TEXT,
    "requestedQty" DECIMAL(12,4) NOT NULL,
    "route" "ReturnCaseRoute",
    "approvedQty" DECIMAL(12,4),
    "receivedQty" DECIMAL(12,4) NOT NULL DEFAULT 0,
    "scrappedQty" DECIMAL(12,4) NOT NULL DEFAULT 0,
    "notArrivedQty" DECIMAL(12,4) NOT NULL DEFAULT 0,
    "payBeforeGoods" BOOLEAN NOT NULL DEFAULT false,
    "agreedNet" DECIMAL(18,4),

    CONSTRAINT "return_case_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "return_case_amounts" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "kind" "ReturnCaseAmountKind" NOT NULL,
    "salesOrderLineId" TEXT,
    "agreedNet" DECIMAL(18,4) NOT NULL,
    "note" TEXT,

    CONSTRAINT "return_case_amounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "return_case_receipts" (
    "id" TEXT NOT NULL,
    "caseLineId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "qty" DECIMAL(12,4) NOT NULL,
    "destination" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "movementId" TEXT,
    "unitCosts" JSONB,
    "bookedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "bookedById" TEXT,

    CONSTRAINT "return_case_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "return_case_events" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "code" TEXT NOT NULL,
    "fromStage" "ReturnCaseStage",
    "toStage" "ReturnCaseStage" NOT NULL,
    "actorId" TEXT,
    "source" "ReturnCaseSource",
    "data" JSONB,

    CONSTRAINT "return_case_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "return_cases_number_key" ON "return_cases"("number");

-- CreateIndex
CREATE UNIQUE INDEX "return_cases_idempotencyKey_key" ON "return_cases"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "return_cases_externalRequestKey_key" ON "return_cases"("externalRequestKey");

-- CreateIndex
CREATE INDEX "return_cases_orderId_idx" ON "return_cases"("orderId");

-- CreateIndex
CREATE INDEX "return_cases_stage_idx" ON "return_cases"("stage");

-- CreateIndex
CREATE INDEX "return_case_lines_caseId_idx" ON "return_case_lines"("caseId");

-- CreateIndex
CREATE INDEX "return_case_lines_salesOrderLineId_idx" ON "return_case_lines"("salesOrderLineId");

-- CreateIndex
CREATE INDEX "return_case_amounts_caseId_idx" ON "return_case_amounts"("caseId");

-- CreateIndex
CREATE INDEX "return_case_amounts_salesOrderLineId_idx" ON "return_case_amounts"("salesOrderLineId");

-- CreateIndex
CREATE UNIQUE INDEX "return_case_receipts_requestId_key" ON "return_case_receipts"("requestId");

-- CreateIndex
CREATE INDEX "return_case_receipts_caseLineId_idx" ON "return_case_receipts"("caseLineId");

-- CreateIndex
CREATE INDEX "return_case_events_caseId_idx" ON "return_case_events"("caseId");

-- CreateIndex
CREATE INDEX "return_case_events_at_idx" ON "return_case_events"("at");

-- CreateIndex
CREATE INDEX "sales_order_refunds_returnCaseId_idx" ON "sales_order_refunds"("returnCaseId");

-- CreateIndex
CREATE INDEX "sales_order_refund_lines_returnCaseLineId_idx" ON "sales_order_refund_lines"("returnCaseLineId");

-- AddForeignKey
ALTER TABLE "sales_order_refunds" ADD CONSTRAINT "sales_order_refunds_returnCaseId_fkey" FOREIGN KEY ("returnCaseId") REFERENCES "return_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_order_refund_lines" ADD CONSTRAINT "sales_order_refund_lines_returnCaseLineId_fkey" FOREIGN KEY ("returnCaseLineId") REFERENCES "return_case_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_cases" ADD CONSTRAINT "return_cases_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "sales_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_case_lines" ADD CONSTRAINT "return_case_lines_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "return_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_case_lines" ADD CONSTRAINT "return_case_lines_salesOrderLineId_fkey" FOREIGN KEY ("salesOrderLineId") REFERENCES "sales_order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_case_lines" ADD CONSTRAINT "return_case_lines_reasonId_fkey" FOREIGN KEY ("reasonId") REFERENCES "return_reasons"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_case_amounts" ADD CONSTRAINT "return_case_amounts_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "return_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_case_amounts" ADD CONSTRAINT "return_case_amounts_salesOrderLineId_fkey" FOREIGN KEY ("salesOrderLineId") REFERENCES "sales_order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_case_receipts" ADD CONSTRAINT "return_case_receipts_caseLineId_fkey" FOREIGN KEY ("caseLineId") REFERENCES "return_case_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_case_events" ADD CONSTRAINT "return_case_events_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "return_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

