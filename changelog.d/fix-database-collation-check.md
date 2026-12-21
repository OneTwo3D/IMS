### Database collation check on update (deployment)
- `update.sh` now reads the database collation, ctype and locale provider and warns (never refuses) when the database is not in the C family, since only the void-mirror statement pins `COLLATE "C"` and everything else follows the database default. See "Database collation" in docs/installation.md.
