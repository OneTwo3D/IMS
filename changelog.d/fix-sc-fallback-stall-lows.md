### Store-credit and chargeback warnings no longer miss two rare cases (xero-sync)

- A removal held ahead of a chargeback before holds were time-stamped, over removals that had no credit note, now still raises the "waiting too long for its chargeback" alert once it has waited 72 hours.
- When an invoice booked on the issued-credit liability (813) has its activity entry lost, a lasting note on the order's unwritten-record warning now stands in for it, so the nightly check no longer raises that invoice as a lost allocation after a later invoice replaces the warning.

Docs: none — both fixes make existing alerts and warnings fire in cases they missed; their wording and the documented behaviour are unchanged.
