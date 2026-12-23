### Mintsoft ASN: a create that did not finish is no longer reported as success

- Pressing **Create ASN** (purchase order or transfer) while an earlier attempt was still running, or after one had died part-way, answered that the ASN already existed and showed a placeholder number. It is now refused as already in progress.
- After five minutes the button can be used again. IMS looks in Mintsoft first: it records the ASN it finds, or creates one if there is none, and creates nothing if Mintsoft cannot be read.
