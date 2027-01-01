/**
 * EVERY TEXT OR JSON COLUMN ON EVERY TABLE WITH A RELATION PATH TO A CUSTOMER OR AN ORDER, CLASSIFIED. The tables are discovered from
 * the Prisma schema's relations by tests/erasure-schema-classification.test.ts, not listed by hand; the two tables that point at an
 * order only by reference id (the email outbox and notifications) are named in that test.
 *
 *   erased        the erasure core overwrites it (see erase-personal-data.ts)
 *   retained      kept on purpose; the reason is the value
 *   not-personal  identifier, status, reference or code that identifies no one on its own
 *
 * Columns are listed as STRINGS in arrays (not as object keys) so that this file is a catalogue of names, not code that
 * reads or writes them; the shadow-reader census reads property names.
 *
 * tests/erasure-schema-classification.test.ts reads prisma/schema.prisma and FAILS when a String or Json
 * column appears on one of these models and is not listed here, so a personal-data column added later cannot
 * silently escape erasure: the author has to decide, in this file, in the same change. It also fails on an
 * entry whose column no longer exists. Only String and Json columns need a verdict: numbers, booleans, dates
 * and enums carry no free text.
 *
 * RETAINED by decision: order totals, tax, lines, currency, ledger and Xero ids, the issued invoice PDF
 * (statutory record, six years) and the refund reason text.
 */
export type ModelClassification = {
  erased: readonly string[]
  notPersonal: readonly string[]
  retained: Readonly<Record<string, string>>
}

export const ERASURE_CLASSIFICATION: Record<string, ModelClassification> = {
  Customer: {
    erased: ['firstName', 'lastName', 'email', 'phone', 'company', 'taxNumber', 'billingAddress', 'shippingAddress', 'notes'],
    notPersonal: ['id'],
    retained: {
      accountingContactId: 'ledger contact id, part of the accounting record',
      accountingContactProvenance: 'ledger contact provenance, part of the accounting record',
    },
  },
  // wcLineBaseline (JSON): WooCommerce line item ids, quantities, SKUs and the order total taken at the first IMS line edit. Product and money figures only: no name, address, email or free text.
  // wcSeenLines (JSON): the WooCommerce line item ids and quantities of the last compared delivery, plus its modified time and a digest. Product figures only.
  SalesOrder: {
    erased: ['customerName', 'customerEmail', 'customerVatNumber', 'customerEori', 'billingAddress', 'shippingAddress', 'notes', 'internalNotes', 'trackingNumber'],
    notPersonal: ['id', 'externalOrderNumber', 'withdrawalLastWcStatus', 'withdrawalRequestId', 'currency', 'language', 'customerId', 'shippingService', 'courierKey', 'shippingMethodId', 'taxRateName', 'shipFromWarehouseId', 'salesRep', 'discountStr', 'discountRestatement', 'discountTaxSplit', 'euVatLineAccount', 'euVatRegimeBasis', 'orderNumber', 'iossNumber', 'deliveryTerm', 'paymentMethod', 'paymentMethodTitle', 'revenueDeferredBatchRef', 'revenueDeferralUnwindReason', 'revenueDeferralUnwindRef', 'revenueDeferralUnwindInvoiceId', 'inventoryAllocatedBatchRef', 'allocationBatchSyncLogId', 'allocationBatchConnector', 'allocationBatchAccountCode', 'allocationBatchPasses', 'wcLineBaseline', 'wcSeenLines'],
    retained: {
      invoiceNumber: 'issued invoice number, statutory record',
      accountingInvoiceId: 'ledger document id, statutory record',
      accountingInvoiceConnector: 'ledger connector, statutory record',
      invoicePdfPath: 'the issued invoice PDF is a statutory record, kept six years',
    },
  },
  Shipment: {
    erased: ['trackingNumber'],
    notPersonal: ['id', 'orderId', 'warehouseId', 'reference', 'shippingService', 'shipmentJournalBatchRef', 'allocatedReliefSyncLogId', 'allocatedReliefConnector', 'allocatedReliefAccountCode', 'cogsRelievedFromInventorySyncLogId', 'lateCostShares'],
    retained: {
    },
  },
  ShoppingCustomerLink: {
    // The ROW is deleted by the erasure (it names the live storefront account); both columns are erased with it.
    erased: ['externalCustomerId', 'metadata'],
    notPersonal: ['id', 'customerId', 'connector'],
    retained: {},
  },
  ShoppingOrderLink: {
    erased: ['metadata'],
    notPersonal: ['id', 'orderId', 'connector'],
    retained: {
      externalOrderId: 'storefront order id, part of the order record',
      externalOrderNumber: 'storefront order number, part of the order record',
    },
  },
  WmsOrderStatusSnapshot: {
    erased: ['deepLinkUrl', 'trackingNumber', 'carrier', 'lastError'],
    notPersonal: ['id', 'orderId', 'connector', 'connectorLabel', 'externalOrderId', 'externalOrderNumber', 'status', 'statusLabel', 'mergedOrderNumbers', 'wcPushedStatus'],
    retained: {
    },
  },
  EmailOutbox: {
    erased: ['toEmail', 'lastError'],
    notPersonal: ['id', 'kind', 'referenceType', 'referenceId', 'lockedBy', 'dispatchKey'],
    retained: {
      subject: 'carries the order reference only ("Order Confirmation <ref>"), never a name',
      html: 'a literal placeholder at enqueue; the body is rendered at send time from the live order',
      attachments: 'none are enqueued for customer-facing kinds; the PDF is rendered at send time',
    },
  },
  Notification: {
    erased: ['title', 'message'],
    notPersonal: ['id', 'userId', 'type'],
    retained: {
      actionUrl: 'an internal path; it is what links the notification to the order',
    },
  },
  // o3d-cdhl: dated partial-payment-removal history; ids, kinds, amounts and the matched ledger payment ids only.
  PaymentRemovalReconciliation: { erased: [], notPersonal: ['id', 'orderId', 'connector', 'accountingInvoiceId', 'kind', 'currency', 'matchedPaymentIds', 'ledgerAction', 'refundId'], retained: {} },
  // Append-only history of the order's paid date: instants and the name of the writer, nothing personal.
  SalesOrderPaidEvent: { erased: [], notPersonal: ['source'], retained: {} },
  SalesOrderRefund: {
    erased: ['accountingWarning', 'settlementReference'],
    notPersonal: ['feeRepaymentAppliedBy', 'creditNoteDuplicateHold', 'deletedById', 'id', 'orderId', 'creditNoteNumber', 'accountingCreditNoteId', 'accountingCreditNoteConnector', 'returnWarehouseId', 'returnReasonId', 'totalsBasis', 'source', 'allocationBasisUnresolved', 'accountingRetrySyncs', 'reversalStagingState', 'returnCostSplit', 'returnShipmentQty', 'deferralAdjustmentRef', 'paymentState', 'settledBy', 'heldEntries', 'returnCaseCover'],
    retained: {
      reason: 'owner decision: the refund reason text is kept',
      deleteReason: 'owner decision (as for the refund reason): the reason an operator gave for deleting a refund is part of the audit record',
      creditNoteNotDuplicate: 'the operator\'s own audit acknowledgements (name, reason, a Xero credit note id and number) that a credit note is not a duplicate; kept like the delete reason',
      feeRepaymentAppliedNote: 'the operator\'s own audit note (their name, then what they typed, at most 500 characters) on an open fee repayment, kept like the delete reason (owner decision: operator audit text is retained). It is operator-typed free text, so "no customer detail" is a convention the form asks for, NOT something IMS checks or enforces',
    },
  },
  // o3d-ngmt.22: the record that a refund recorded in error was deleted. Keyed to its order by id only (no foreign key, so it outlives a deleted order). Ids, a credit note number,
  // amounts and a JSON of the reversed movements (ids and quantities); the one free-text column is the operator's delete reason, retained like the refund's own reason.
  SalesOrderRefundDeletion: {
    erased: [],
    notPersonal: ['refundId', 'orderId', 'creditNoteNumber', 'accountingCreditNoteId', 'deletedById', 'voidSyncLogId'],
    retained: {
      reason: 'owner decision (as for the refund reason): the reason an operator gave for deleting a refund is part of the audit record',
      reversal: 'the deleted refund\'s lines are copied whole into it (ids, amounts, cost snapshots and each line\'s description text, retained like the line itself); the rest is ids and quantities of reversed movements',
    },
  },
  // o3d-iil0b: which returns-inbox arrival (and how many of its units) a refund adopted. Ids and a quantity only.
  SalesOrderRefundInboxAdoption: { erased: [], notPersonal: ['refundId', 'inboxId'], retained: {} },
  // A shop basket and its lines. No relation to Customer (`customerId` is a plain column), so both are listed by name in the schema test. The contact
  // data, the addresses and the codes are a person's; `guestTokenHash` is a hash of a random token, or `erased:<random id>`, which names nobody.
  Cart: { erased: ['vatNumber', 'eori', 'contactName', 'contactEmail', 'contactPhone', 'shipTo', 'billTo', 'codes'], notPersonal: ['id', 'customerId', 'guestTokenHash', 'channel', 'currency', 'customerType', 'shippingOptionId'], retained: {} },
  CartLine: { erased: [], notPersonal: ['id', 'cartId', 'productId'], retained: {} },
  // A checkout of a basket and the stock it holds. `frozenInput` is what the person entered. `frozenQuote` is kept: it holds products, amounts, ids and
  // codes of the engine, and no name, address, e-mail, phone, business identifier or coupon code (tests/db/cart-checkout-start.test.ts).
  // `couponCodes` is kept although `Cart.codes` is erased: the business keeps the coupon codes on past orders (the order's invoice is built from them), and only a code
  // that exists as a coupon is ever accepted, so a typed e-mail address or name is not kept unless a coupon is called that.
  CartCheckout: { erased: ['frozenInput'], notPersonal: ['id', 'cartId', 'frozenQuote', 'quoteHash', 'currency', 'paymentProvider', 'paymentReference', 'captureState', 'salesOrderId', 'lastErrorCode', 'couponCodes', 'businessIdCheckedById'], retained: {} },
  CartStockHold: { erased: [], notPersonal: ['id', 'checkoutId', 'productId'], retained: {} },
  // Cart comparison results. `parts` holds amounts and `trace` holds SKUs, amounts, ids and codes only (an allowlist, lib/domain/cart/comparison/
  // trace-redaction.ts, whose tests prove that no name, address, e-mail, VAT number or coupon code gets through); `marks` holds code words
  // and `shopMarkup` the currency plugin's markup (a percentage or number, `none` or `unreadable`).
  CartComparisonResult: { erased: [], notPersonal: ['id', 'salesOrderId', 'kind', 'status', 'cause', 'skipReason', 'region', 'currency', 'parts', 'marks', 'shopMarkup', 'wooScheme', 'imsScheme', 'trace'], retained: {} },
  // CRM customer identity: the insert-only merge / unmerge audit. Ids only (the pair of customer ids and the staff user who decided); no name, email or free text,
  // so there is nothing to erase, and the rows are KEPT by an erasure (the audit trail of who was joined to whom must survive). No foreign keys: it is reached by id.
  CustomerMergeEvent: { erased: [], notPersonal: ['customerId', 'otherCustomerId', 'decidedByUserId'], retained: {} },
  // CRM cluster erasure request: the saved member list of a whole-person erasure. Ids only (the customers it covered and the staff user who asked); no name, email or
  // free text, so there is nothing to erase and the row is KEPT as the proof of what the erasure covered. No foreign keys: reached by id. memberIdentityKeys holds
  // SHA-256 digests of the members' folded emails (member id -> digest) while the request is PENDING, and is emptied when it completes or is cancelled.
  CustomerClusterErasure: { erased: [], notPersonal: ['requestedCustomerId', 'memberIds', 'requestedByUserId', 'excludedMemberIds', 'cancelledByUserId', 'memberIdentityKeys'], retained: {} },
  // Linked by a relation, with no text or JSON column of their own (only keys, amounts and dates).
  CogsEntry: { erased: [], notPersonal: [], retained: {} },
  CostLayer: { erased: [], notPersonal: ['returnMovementId', 'fxRateSource'], retained: {} },
  // A supplier replacement's value rows: quantities, costs and where the exchange rate came from. Supplier side only.
  PurchaseReturnReplacementValue: { erased: [], notPersonal: ['fxRateSource'], retained: {} },
  CostLayerRevaluation: { erased: [], notPersonal: ['reason'], retained: {} },
  CostLayerSourceLine: { erased: [], notPersonal: ['sourceCostLayerId'], retained: {} },
  OrderAllocation: { erased: [], notPersonal: ['costLayerSnapshot'], retained: {} },
  SalesOrderLinePeg: { erased: [], notPersonal: ['createdById', 'endedById', 'receivedByWarehouse', 'seenLandedByWarehouse'], retained: {} },
  Payment: {
    erased: ['notes'],
    notPersonal: ['currency', 'method'],
    retained: { reference: 'the payment reference / transaction id reconciles the receipt with the bank and the ledger' },
  },
  SalesOrderInvoiceDocument: {
    erased: [],
    notPersonal: ['connector', 'externalDocumentId', 'externalStatus', 'sha256', 'evidenceKey', 'source', 'language'],
    retained: {
      documentNumber: 'issued invoice / credit note number, statutory record',
      storedPath: 'the issued invoice / credit note PDF is a statutory record, kept six years',
      facts: 'what the issued invoice was rendered from (buyer name and address as printed on it): part of the statutory record, kept six years',
    },
  },
  // lastResult is a fixed vocabulary written by IMS (covered, fired, not-eligible, no-tracking, order-gone, window-closed), never remote free text.
  TrackshipRefireState: { erased: [], notPersonal: ['id', 'orderId', 'lastResult'], retained: {} },
  InvoiceStorePublication: { erased: [], notPersonal: ['noteInvoiceId', 'noteStoreId', 'flagDocumentId'], retained: {} },
  InvoiceDocumentFetchState: { erased: [], notPersonal: ['subjectKey', 'lastError', 'leaseHolder', 'source'], retained: {} },
  ReturnExpectation: { erased: [], notPersonal: ['reference', 'transitJournalKey'], retained: {} },
  ReturnExpectationLine: { erased: [], notPersonal: ['sku', 'costSnapshot'], retained: {} },
  // reason: the operator's business reason for writing off goods that never came back. It supports a ledger journal (DR COGS / CR Stock in Transit), so it is kept with it; the dialog tells operators not to enter customer details.
  ReturnExpectationWriteOff: { erased: [], notPersonal: ['requestKey', 'userId', 'lines', 'journalKey', 'ledgerOutcome'], retained: { reason: 'the operator\'s business reason for a write-off, kept with the ledger journal it supports' } },
  SalesOrderLine: {
    erased: [],
    notPersonal: ['wclcFeeKind', 'sku', 'discountStr', 'fulfillmentRequirements', 'exchangeForRefundId'],
    retained: {
      description: 'the product or fee text on an invoiced line: part of the retained sale record',
      customerDescription: 'the same product text in the customer\'s language, printed on the sale record instead of it',
    },
  },
  SalesOrderRefundLine: {
    erased: [],
    notPersonal: ['costLayerSnapshot', 'accountingTaxType', 'lineKind', 'postingTaxType', 'discountTaxRateId'],
    retained: { description: 'the text on a refunded line: part of the retained credit-note record' },
  },
  ShipmentLine: { erased: [], notPersonal: ['costLayerSnapshot'], retained: {} },
  // Return cases: the customer's typed reason, the staff note and the refusal text for the customer are erased; ids, quantities, amounts and dates stay.
  // Events hold ids and quantities only (lib/domain/returns/stage.ts). number is `RMA` + the shop order number: it names an order, not a person.
  ReturnCase: {
    // requestFingerprint is a hash over the typed notes.
    erased: ['customerNote', 'staffNote', 'customerReason', 'requestFingerprint'],
    notPersonal: ['id', 'number', 'orderId', 'decidedById', 'replacementOrderId', 'idempotencyKey', 'externalRequestKey', 'openQuestion'],
    retained: {},
  },
  ReturnCaseLine: { erased: ['notArrivedReason', 'payBeforeGoodsReason'], notPersonal: ['id', 'caseId', 'salesOrderLineId', 'componentProductId', 'reasonId'], retained: {} },
  ReturnCaseAmount: { erased: ['note'], notPersonal: ['id', 'caseId', 'salesOrderLineId', 'refundId'], retained: {} },
  ReturnCaseReceipt: { erased: [], notPersonal: ['id', 'caseLineId', 'productId', 'destination', 'requestId', 'movementId', 'unitCosts', 'bookedById', 'requestFingerprint', 'reversedById', 'reversalRequestId'], retained: {} },
  ReturnCaseEvent: { erased: [], notPersonal: ['id', 'caseId', 'code', 'actorId', 'data'], retained: {} },
  StockMovement: { erased: ['note'], notPersonal: ['referenceType', 'referenceId', 'idempotencyKey'], retained: {} },
  WmsOrderDiscrepancy: {
    erased: ['detail'],
    notPersonal: ['connector', 'category', 'status'],
    retained: { externalOrderNumber: 'the warehouse order number reconciles the order with the warehouse' },
  },
  WmsOrderPushLink: {
    erased: ['lastError', 'dispatchLastError', 'dispatchUnresolvedError'],
    // doublePostageDetail: order numbers, currency and amounts only (built by decideDoublePostage); no name, address or contact.
    notPersonal: ['connector', 'courierForm', 'courierFormName', 'pushWarehouseId', 'lineSnapshotToken', 'amendLeaseOwner', 'courierTaskService', 'doublePostageDetail',
      // Mixed-warehouse scope: a mode, a version, a hash of the lines sent, stamps, a fixed-vocabulary freeze reason and minor-unit amounts. No person is named.
      'scopeHash', 'scopeFrozenReason',
      // A one-way SHA-256 of the header body last applied while the items were held back: no person is readable from it, and an erased order builds a different header, so it never matches again.
      'headerAppliedDigest',
      // The SKU actually sent per order line ({ lineId: { own, sent } }): line ids and SKUs only. No person is named.
      'sentLineSkus'],
    retained: {
      externalOrderId: 'the warehouse order id reconciles the order with the warehouse',
      externalOrderNumber: 'the warehouse order number reconciles the order with the warehouse',
    },
  },
  WmsOrderPushItem: {
    // The warehouse's own line ids with the SKU and quantity of each line: no person is named. Deleted with its link (cascade).
    erased: [],
    notPersonal: ['linkId', 'externalOrderId', 'externalItemId', 'sku'],
    retained: {},
  },
  WmsOrderPushScopeLine: {
    // The part of an order sent to the warehouse: the order line id, SKU and quantity of each line. No person is named. Deleted with its link (cascade).
    erased: [],
    notPersonal: ['linkId', 'orderLineId', 'sku'],
    retained: {},
  },
  WmsDespatchApplication: {
    // One row per applied warehouse despatch: an idempotency key built from IDs and the shipment ids shipped. No person is named. Deleted with its link (cascade).
    erased: [],
    notPersonal: ['linkId', 'idempotencyKey', 'shipmentIds', 'externalOrderId'],
    retained: {},
  },
  WmsOperatorTask: {
    // Operator query tasks: the warehouse and IMS order numbers, SKUs, quantities and line ids, in fixed wording built by IMS. No person is named
    // and no free text from the customer or the warehouse is stored (the connector's error text is not copied in). Deleted with its order (cascade).
    erased: [],
    notPersonal: ['id', 'connector', 'orderId', 'externalOrderId', 'queryText', 'payload', 'contentHash', 'doneBy'],
    retained: {},
  },
  WmsMergeHold: {
    // Merge-hold identity: one row per (connector, order). The warehouse order id, the merge group basis (a hash of order ids) and a state machine. lastError is the
    // connector's refusal or exception text (clipped to 300 chars) and can echo the recipient, so an erasure clears it to the identity-free marker (scrubLinkedFreeText).
    // clearReason is IMS-built wording naming only a warehouse status. The task payloads a hold raises (WmsOperatorTask) carry order ids and order numbers and fixed warning
    // text only: no name or address is copied in. Deleted with its order (cascade).
    erased: ['lastError'],
    notPersonal: ['id', 'connector', 'orderId', 'externalOrderId', 'groupBasis', 'clearReason'],
    retained: {},
  },
  // Supporting documents attached to an order. A SALES order's attachment can hold the customer's personal data in its CONTENT (a customer purchase order, an
  // email, a proof of address), which cannot be redacted, so an erasure DELETES the rows (live and soft-deleted) and the files of the erased orders
  // (deleteSalesOrderAttachmentsInTx + removeOrderAttachmentFiles). The original file name can carry a name and goes with the row. A PURCHASE order's
  // attachments are supplier-side commercial documents, not personal data of a customer, and are not reached by an erasure (a purchase order has no customer link).
  OrderAttachment: {
    erased: ['originalFilename'],
    notPersonal: ['id', 'storedName', 'mimeType', 'sha256', 'uploadedByUserId'],
    retained: {},
  },
  WmsReturnsInbox: {
    erased: ['reason', 'rawPayload', 'resolutionNote'],
    notPersonal: ['connector', 'externalReturnId', 'sku', 'reference', 'resolvedBy', 'clearedLines'],
    retained: {},
  },
  // Sales-order custom field values (product values are not personal and are not linked to an order). The text and JSON an operator types
  // into an order's custom fields can be about the person, so both are erased: the erasure DELETES every value row of the order.
  CustomFieldValue: {
    erased: ['valueText', 'valueJson'],
    notPersonal: ['id'],
    retained: {},
  },
}

// Reached from an erased order's return by the inbox row id / the order id, not by a foreign key (named in the schema test).
// The suppression table is keyed by ADDRESS: the erasure deletes the rows for the subject's addresses (the address and the mail server's raw text).
// Refused-or-stalled action records: keyed by an entity id (no foreign key, so the row outlives a deleted order). The intent is the warehouse push summary
// (order number, SKUs, quantities, amounts) and the detail is fixed wording built by IMS from a status token: no person is named and no remote free text
// is stored, so nothing is erased and no free-text guard is needed.
ERASURE_CLASSIFICATION.RefusedAction = {
  erased: [],
  notPersonal: ['entityType', 'entityId', 'action', 'gate', 'intent', 'detail', 'resolution'],
  retained: {},
}
// WooCommerce-vs-IMS order divergence records: keyed by the order id (no foreign key, so the row outlives a deleted order). The differences are built by IMS
// from SKUs, quantities and amounts only (never a payload's free text, name, address or note), so nothing is erased and no free-text guard is needed.
ERASURE_CLASSIFICATION.WcOrderDivergence = {
  erased: [],
  notPersonal: ['orderId', 'externalOrderId', 'externalOrderNumber', 'differences', 'fingerprint', 'resolution', 'amendmentClaim'],
  retained: {},
}
// Once-only record of a withdrawal outcome written to the storefront: the order id, a request key (`r<request id>` / `u:<order id>` / `x:<order id>:<request id>`), the outcome kind (a log action code) and a result code. Ids and codes: no name, address, email or free text.
ERASURE_CLASSIFICATION.WcWithdrawalOutcome = { erased: [], notPersonal: ['id', 'orderId', 'requestKey', 'outcomeKind', 'result'], retained: {} }
ERASURE_CLASSIFICATION.WcOrderDivergenceRecheck = { erased: [], notPersonal: ['orderId', 'externalOrderId'], retained: {} }
// Xero payment-matching results: one row per customer receipt, keyed by the payment and order ids (no foreign key, so the row outlives a deleted receipt). It holds ids, a Xero
// bank-account id, an amount, a currency and a reason code in fixed wording built by IMS: no person is named and no remote free text is stored, so nothing is erased.
ERASURE_CLASSIFICATION.XeroPaymentMatch = {
  erased: [],
  notPersonal: ['paymentId', 'orderId', 'mode', 'reason', 'detail', 'bankAccountId', 'currency', 'accountingInvoiceId', 'claimToken'],
  retained: {},
}
ERASURE_CLASSIFICATION.EmailSuppression = { erased: ['email', 'reason'], notPersonal: ['id', 'source'], retained: {} }
ERASURE_CLASSIFICATION.WmsMutationEvent = {
  erased: ['before', 'after'],
  notPersonal: ['connector', 'action', 'entityType', 'entityId', 'externalId', 'summary', 'error', 'jobId', 'triggeredBy'],
  retained: {},
}
// The returns sync no longer copies the raw warehouse record here (only the return id); rows written before that are cleared by the erasure (raw-payloads.ts).
ERASURE_CLASSIFICATION.WmsSyncLog = {
  erased: ['payload'],
  notPersonal: ['jobId', 'sku', 'productId', 'reason'],
  retained: {},
}
// The raw storefront copies: reached by the storefront order id inside the payload, not by a relation (named in the schema test). The payload is replaced
// by an allowlist projection, the error text by the marker; every other column is an id, a status, a count or a clock.
ERASURE_CLASSIFICATION.ShoppingWebhookEvent = {
  erased: ['payloadJson', 'lastError'],
  notPersonal: ['connector', 'resource', 'externalEventId', 'topic', 'payloadHash', 'originAttestation', 'status'],
  retained: {},
}
ERASURE_CLASSIFICATION.ShoppingSyncLog = {
  erased: ['payload', 'errorMessage'],
  notPersonal: ['connector', 'entityType', 'entityId', 'externalId', 'recordKind'],
  retained: {},
}

// The derived accounting copies: reached by (referenceType, referenceId) / (sourceEntityType, sourceEntityId) = the order and its refunds, not by a relation (named in the schema test).
// The contact block of a payload is scrubbed by derived-copies.ts / erase-personal-data.ts (email always; name kept only where the copy may describe a posted, retained document).
ERASURE_CLASSIFICATION.AccountingSyncLog = {
  erased: ['payload', 'errorMessage'],
  notPersonal: ['connector', 'referenceType', 'referenceId', 'settlementBasis', 'connectionProvenance', 'createDispatchIdempotencyKey', 'followUpObligations', 'payloadAccountNets'],
  retained: {
    externalTransactionId: 'the ledger document id reconciles the posted document',
    attemptedInvoiceNumber: 'the invoice number is part of the retained invoice record',
  },
}
ERASURE_CLASSIFICATION.AccountingEvent = {
  erased: ['linesJson'],
  notPersonal: ['type', 'sourceEntityType', 'sourceEntityId', 'status', 'idempotencyKey', 'currency', 'externalSystem', 'revisionOrderBasis', 'voidBasis', 'postBasis', 'reversalOfId'],
  retained: { externalId: 'the ledger document id reconciles the posted document' },
}
// The event log's MESSAGE is free text: a final failure writes the raw connector error into it (it can echo the customer's or a third party's name), so it is
// replaced by the marker; the superseded body in metadata can hold a contact block. The action stays: it says what happened.
ERASURE_CLASSIFICATION.AccountingEventLog = { erased: ['metadata', 'message'], notPersonal: ['action'], retained: {} }

// Keyed by the storefront order id only; it carries no personal data (named in the schema test: no relation reaches it).
ERASURE_CLASSIFICATION.StorefrontCustomerErasureTombstone = { erased: [], notPersonal: ['connector', 'customerKeyHash'], retained: {} } // a hash of connector + storefront customer id: no raw identifier
ERASURE_CLASSIFICATION.StorefrontOrderErasureObligation = { erased: [], notPersonal: ['connector', 'externalOrderId'], retained: {} }

// Scanner notifications (they point at an order by source key and path only). A title is a document number, a count or a fixed bell
// title, a body an order total (the pairing warning holds a fixed text and a date): no name, address, e-mail or free text. Data retention empties the text after 30 days.
ERASURE_CLASSIFICATION.PushEvent = {
  erased: [],
  notPersonal: ['type', 'sourceKey', 'path', 'po', 'userId'],
  retained: {
    title: 'document number, count, the title of a staff bell notification or a fixed scanner pairing text; no customer identity',
    body: 'the order total on a new order notification, part of the accounting figures that are kept; on a pairing warning a fixed text and a date',
  },
}

export function classifiedColumns(model: string): string[] {
  const c = ERASURE_CLASSIFICATION[model]
  return c ? [...c.erased, ...c.notPersonal, ...Object.keys(c.retained)] : []
}

// Holds on quarantine stock (handheld scanner): about a product in a warehouse, with no link to an order or a customer.
ERASURE_CLASSIFICATION.QuarantineHold = {
  erased: [],
  notPersonal: ['requestId', 'createdById', 'endedById'],
  retained: {
    reason: 'operator-typed note on why stock is held, kept with the hold history like other operator audit text. That it holds no customer detail is a convention, NOT something IMS checks',
  },
}

ERASURE_CLASSIFICATION.PurchaseOrderLineShortClosing = {
  erased: [],
  notPersonal: ['requestId', 'poLineId', 'source', 'reasonId', 'accountCode', 'journalKey', 'journalConnector', 'journalTransitAccount', 'createdById', 'undoneById', 'undoRequestId', 'warnings'],
  retained: {
    note: 'operator-typed note on closed missing units of a supplier order line, kept as history like other operator audit text. That it holds no customer detail is a convention, NOT something IMS checks',
    undoNote: 'operator-typed note on reopening them, on the same terms',
  },
}

ERASURE_CLASSIFICATION.PurchaseOrderLineShortClosingBill = {
  erased: [],
  notPersonal: ['closingId', 'purchaseInvoiceId', 'creditNoteId'],
  retained: {},
}

ERASURE_CLASSIFICATION.PoShortCreditRequest = {
  erased: [],
  notPersonal: ['requestId', 'kind', 'creditNoteId', 'createdById'],
  retained: {
    fingerprint: 'the figures, credit note number and operator-typed reason of one supplier credit request, kept so that a repeat saves nothing twice. That it holds no customer detail is a convention, NOT something IMS checks',
  },
}

ERASURE_CLASSIFICATION.PurchaseOrderLineShortNote = {
  erased: [],
  notPersonal: ['requestId', 'poLineId', 'createdById'],
  retained: {
    note: 'operator-typed note on a supplier order line, kept as history like other operator audit text. That it holds no customer detail is a convention, NOT something IMS checks',
  },
}
// The product editor's working copy and publications: product text written about goods, and staff ids. No customer is linked to either.
ERASURE_CLASSIFICATION.ProductCopy = {
  erased: [],
  notPersonal: ['id', 'locale', 'name', 'slug', 'shortDescription', 'description', 'specs', 'seo', 'origin', 'sourceHash', 'sourceParts', 'findings', 'mediaTexts', 'sentBackSourceHash', 'approvedById', 'updatedById'],
  retained: {},
}
// Machine translation: masked product text already translated, and the day's token and money counts. Product text only; the draft test holds that nothing else is sent.
ERASURE_CLASSIFICATION.TranslationMemoryEntry = { erased: [], notPersonal: ['id', 'sourceLocale', 'targetLocale', 'maskedSourceSha256', 'maskedTarget'], retained: {} }
ERASURE_CLASSIFICATION.ProductTranslationSpend = { erased: [], notPersonal: ['day'], retained: {} }
ERASURE_CLASSIFICATION.ProductPublication = { erased: [], notPersonal: ['id', 'snapshot', 'snapshotHash', 'publishedById'], retained: {} }
// Product pictures and downloads, their texts in the shop's languages and where the shop had them: nothing about a person.
ERASURE_CLASSIFICATION.ProductMedia = {
  erased: [],
  notPersonal: ['id', 'productId', 'kind', 'storageKey', 'bytesSha256', 'mime', 'alt', 'title', 'sourceUrl', 'sourceAliases', 'externalImageId'],
  retained: {},
}
// Brands, tags, category pages, attributes and what products hold of them: words about goods. No customer is linked to any of it.
ERASURE_CLASSIFICATION.Brand = { erased: [], notPersonal: ['id', 'name', 'nameNormalized', 'copy', 'logoMediaKey'], retained: {} }
ERASURE_CLASSIFICATION.ProductTag = { erased: [], notPersonal: ['id', 'name', 'nameNormalized', 'copy'], retained: {} }
ERASURE_CLASSIFICATION.ShoppingTermLink = { erased: [], notPersonal: ['id', 'connector', 'kind', 'locale', 'externalTermId', 'imsId'], retained: {} }
ERASURE_CLASSIFICATION.ProductTagLink = { erased: [], notPersonal: ['productId', 'tagId'], retained: {} }
ERASURE_CLASSIFICATION.ProductCategoryLink = { erased: [], notPersonal: ['productId', 'categoryId'], retained: {} }
ERASURE_CLASSIFICATION.ProductCategoryCopy = { erased: [], notPersonal: ['id', 'categoryId', 'locale', 'name', 'slug', 'description', 'seo'], retained: {} }
ERASURE_CLASSIFICATION.ProductAttribute = { erased: [], notPersonal: ['id', 'code', 'label', 'type', 'unit', 'swatchKind'], retained: {} }
ERASURE_CLASSIFICATION.ProductAttributeValue = { erased: [], notPersonal: ['id', 'attributeId', 'code', 'label', 'swatchHex', 'swatchMediaKey'], retained: {} }
ERASURE_CLASSIFICATION.ProductAttributeAssignment = { erased: [], notPersonal: ['id', 'productId', 'attributeId', 'attributeType', 'valueId', 'text', 'linkedProductId'], retained: {} }
