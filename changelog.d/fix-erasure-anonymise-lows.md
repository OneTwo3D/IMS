### Anonymise: honest stop messages, request marked finished only when every record is erased (erasure)

- A storefront step stopped by a request that another click had already completed is now reported as completed (and audited as such), not as cancelled. A cancel says that a further click starts a new request, not a resume.
- A refusal on the mid-run call no longer repeats "stays open, resumes it" or shows an "N of M" count that could exceed M, and no longer claims earlier records were erased at the storefront when they were local-only. A mid-run "no usable email" refusal says the request stays open.
- A person erasure is stamped COMPLETE only after checking that every saved record (excluded ones apart) is erased; a record left live by a concurrent run is erased first.
- The walk that only reports held-back records no longer stops a request from completing when a held record sits in a cluster of more than 200 records.

Docs: help-docs/erasure.md (what the stop messages mean and when a request is marked finished).
