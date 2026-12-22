### Untaxed export shipping naming other 0% rates, and zero-quantity lines in the COGS report (WooCommerce, analytics)

- A WooCommerce order sent outside the UK and the EU, with untaxed shipping that names two or more mapped 0% rates of other types (none of them ZERORATEDOUTPUT), is no longer held when IMS holds exactly one eligible ZERORATEDOUTPUT rate: the shipping posts on it. With no eligible rate or several, it stays held.
