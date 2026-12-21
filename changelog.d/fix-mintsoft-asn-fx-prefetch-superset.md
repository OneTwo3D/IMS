### Mintsoft stock alignment no longer refuses a valid align-up when an ASN is claimed mid-sweep (inventory)
- With per-event FX on, the align-up reads the Xero prepayment of each purchase order it might credit before taking its locks. That early read skipped ASNs that had not yet been sent to the warehouse, so an ASN claimed for creation a moment later was a valid candidate whose foreign-currency order had no FX check, and the alignment was refused until the next sweep. The early read now covers every open ASN line; whether a line may actually absorb the rise is still decided under the lock.

Docs: none — internal ordering of a pre-lock read; operator-visible behaviour is unchanged apart from one fewer transient refusal.
