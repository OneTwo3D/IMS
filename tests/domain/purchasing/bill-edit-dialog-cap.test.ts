import assert from 'node:assert/strict'
import test from 'node:test'
import { purchaseBillEditMaxQty } from '@/lib/domain/purchasing/bill-dialog-cap'
import { validatePurchaseInvoiceLineLimits } from '@/lib/domain/purchasing/purchase-invoice-edit'

/** The edit-bill dialog must allow exactly what the server accepts on the edited row, over every mix of kept, billed and credited. */
test('the edit-bill dialog allows exactly the quantities the server accepts', () => {
  const ordered = 6
  for (const supplierPrepaid of [false, true]) {
    for (let received = 0; received <= ordered; received++) {
      for (let onRow = 1; onRow <= ordered; onRow++) {
        for (let elsewhere = 0; onRow + elsewhere <= ordered; elsewhere++) {
          for (let credited = 0; credited <= onRow + elsewhere; credited++) {
            const accepted = (qty: number) => {
              try {
                validatePurchaseInvoiceLineLimits({
                  lineData: [{ poLineId: 'l1', qtyBilled: qty, totalForeign: qty, description: null } as never],
                  alreadyBilledLines: elsewhere > 0 ? [{ poLineId: 'l1', costLineId: null, qtyBilled: elsewhere, totalForeign: elsewhere } as never] : [],
                  poLineById: new Map([['l1', { qty: ordered, qtyReceived: received, qtyReturned: 0, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0, qtyCredited: credited, product: { sku: 'A' } } as never]]),
                  costLineById: new Map(),
                  allowBillBeforeReceipt: supplierPrepaid,
                  grandfatheredQtyByPoLineId: new Map([['l1', onRow]]),
                })
                return true
              } catch {
                return false
              }
            }
            let serverMax = 0
            while (accepted(serverMax + 1)) serverMax += 1
            const dialogMax = purchaseBillEditMaxQty({ qty: ordered, qtyKept: received, qtyBilled: onRow + elsewhere, qtyCredited: credited, qtyClosedShort: 0, qtyClosedBilled: 0 }, onRow, supplierPrepaid)
            assert.equal(dialogMax, serverMax, `prepaid ${supplierPrepaid}, kept ${received}, row ${onRow}, elsewhere ${elsewhere}, credited ${credited}`)
          }
        }
      }
    }
  }
})
