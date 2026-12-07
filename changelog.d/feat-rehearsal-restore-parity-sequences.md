### Fresh-install rehearsal: the restore drill now checks sequences, the schema, other schemas and extensions
- The restore drill (step 9 of `npm run rehearse:first-install`) used to compare only row counts and content digests of the `public` tables. It now also fails on any difference in sequence positions (`last_value` and `is_called`), on any difference between the source and restored schema (tables, columns, constraints, indexes, enums, triggers, views, functions, sequence definitions), and on a schema or extension that is missing, invented or at another version. A non-public schema that holds tables is listed as a warning because its rows are not compared. Read only on the source database.

Docs: docs/installation.md (rehearsal step 9).
