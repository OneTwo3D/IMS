### EU commodity codes: the 2027 list takes over on 1 January 2027 (customs)

- IMS now holds the EU CN8 list for both 2026 and 2027 and uses the one for the calendar year in UK time. It changes by itself at 00:00 on 1 January 2027; no action or restart is needed on the day.
- Codes that end in 2026 are refused from then, for example neodymium magnets `85051110`, replaced by `85051120`. Products still on an ended code are pushed to the warehouse without a commodity code and raise an **INVALID_HS_CODE** discrepancy until the code is changed. The warehouse keeps the code it already holds until then, and the discrepancy now says which one that is.
- The `not_in_2026` flag is now shown as **not in CN list**.
