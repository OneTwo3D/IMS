### Installer: a re-run no longer switches invoice PDFs to an empty directory (install)
- Re-running `install.sh` on an install whose `.env` has no `INVOICE_PDF_STORAGE_DIR` and whose legacy directory (`data/invoices` under the install dir) already holds PDFs now keeps that directory and writes it to `.env`, instead of repointing to the new empty default. A legacy path that cannot be kept safely (symlink, not a directory) stops the run before anything is changed. Fresh installs are unchanged.

Docs: docs/installation.md updated.
