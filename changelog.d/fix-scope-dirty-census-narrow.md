### Completed-order leftovers release: kit with an edited recipe, and a stricter scope-dirty census
- The completed-order leftovers release no longer refuses with "re-allocate this order" when a kit's component recipe was edited after the order was allocated. An operator cannot re-allocate a completed order, so the stale-recipe check is skipped for this one action; open orders and refunds are unchanged.
- Added database tests for releasing a kit order and for the stale-recipe case.
- The warehouse scope-dirty census no longer exempts whole functions: a mark that sits behind the caller's `markWmsDirty !== false` argument is recognised as the default, and a second check pins every caller that passes the opt-out (today only the completed-order release).
