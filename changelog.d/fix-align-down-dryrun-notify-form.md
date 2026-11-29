### Mintsoft align-down: first live breaker trip notifies; binding dialog is honest (WMS)
- **First live trip after a dry run now notifies.** A dry run records the breaker's keys but never notifies, and confirming the alignment creates no job, so the first live trip saw identical keys and paged nobody while every live run was held. A previous trip now counts as already notified only if that run was live. A live run that clears a previous live trip sends one "circuit breaker cleared" notice.
- The "previous run" used by the persistence gate and the breaker skips a binding-save handover job (which sat between two real runs and re-armed everything) and only considers runs that started before the current one.
- **Add Binding dialog** only creates bindings, so the earlier preload looked like an editor but failed on save. A warehouse that already has a binding now shows a notice pointing to the bindings table and disables Add; switching warehouse resets the form (keeping the chosen warehouse).
- A rejected accounting-settings read is no longer cached for the rest of a run.
- No migration.
