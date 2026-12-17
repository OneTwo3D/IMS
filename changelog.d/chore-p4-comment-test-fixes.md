### Comment and test hardening from the go-live review lows (internal)

- The no-op migration for the shadow-write index records that its checksum changed after the rig applied the original; a claim-boundary test now asserts the stale abandoned flag is cleared (and left unwritten when never attempted); a hand-link comment no longer overstates the push sweep's heal.

Docs: none
