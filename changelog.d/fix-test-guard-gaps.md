### Tests

- The census of the database fence identity arguments now requires the fence helper to be the command that receives them, so a different command on the same line, after `;`, `&&`, `||`, `|` or `&`, or inside a substitution, is reported.
- Database concurrency fixtures no longer truncate their unique tags and warehouse codes in a way that cut off the random part.
