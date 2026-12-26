### Two tests no longer fail by chance (tests)

- The erasure test looked for the bare digits `7700` of a phone number, and the shop recording test for the coupon id `4711`. Both also turn up now and then in random ids, which failed a CI run although nothing was wrong. The phone fragments now keep a space of the number, and the coupon id has ten digits.
