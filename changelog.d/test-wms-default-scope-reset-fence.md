### Warehouse delta cursor reset fence (tests)
- A PostgreSQL concurrency test now shows that, for a warehouse connector using the default scope lock, the reset generation alone stops a sweep that spans a cursor reset from saving its old watermark, provided the reset takes the same lock. Code comments say so.

Docs: none — tests and code comments only; no behaviour or operator text changes.
