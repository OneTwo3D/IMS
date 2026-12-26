### Supplier return warnings are not lost, and ask for a check before a second credit (purchasing)

- What a supplier return still has to report (billed returned units, credit note checks, an exchange-rate or return journal that was not queued) is now kept with the return until it is written. If the program stopped just after booking a return, or after changing a replacement to a credit, sending the same request again writes the warnings once and shows the notice. A return journal the accounting queue refuses is listed in the exception inbox as soon as the return is booked.
- The warning after a return no longer says to raise a supplier credit when the order already has a supplier credit note or has more than one bill: it says to check the supplier credit notes first.
- Units billed but never received are now shown on the order once it is received, also when the supplier is no longer marked prepaid.
- Spend report: an order is shared between categories by each line's value including VAT, so a category with closed units cannot show a negative figure.
- The over-billed amount on a purchase order says it excludes VAT.
