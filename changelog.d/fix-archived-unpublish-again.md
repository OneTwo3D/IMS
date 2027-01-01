### Fixed

- A product that is Archived in IMS and then published in the shop is now switched off there again, as a Component is, with an activity log entry. IMS stops after three writes of its status in 24 hours, so that something which keeps publishing it cannot keep both systems writing.
- Sync > Exceptions now shows why IMS gave up retrying an outside-IMS despatch (and that a reopened order needs a decision), instead of the first message. A completion sent again by the shop now books an order that had no lines when IMS gave up and has them now.
- The stock count product picker calls its filters "All except archived", "Archived only" and "All, archived included"; product screens use the shared status wording.
