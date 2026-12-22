### Untaxed export shipping naming other 0% rates, and zero-quantity lines in the COGS report (WooCommerce, analytics)

- A WooCommerce order sent outside the UK and the EU, with untaxed shipping that names two or more mapped 0% rates of other types (none of them ZERORATEDOUTPUT), is no longer held when IMS holds exactly one eligible ZERORATEDOUTPUT rate: the shipping posts on it. With no eligible rate or several, it stays held.
- The COGS report no longer counts a sales line's revenue and credit once per group when the line's dispatched quantity is zero or less and it appears in several groups: they are split equally between those groups, so the totals count the line once.
--
- Internal: the sub-ledger journal cross-check now requires every journal counter from its caller. No behaviour change.
