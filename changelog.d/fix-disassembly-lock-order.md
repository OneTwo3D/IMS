### Disassembly completion locks stock in the shared order (manufacturing)

- Completing a disassembly now takes the stock rows of its output and components up front in the same product/warehouse order assembly and transfers use, so an assembly and a disassembly over overlapping products can no longer abort each other with a database deadlock. Behaviour, errors and processing order are otherwise unchanged.
- New real-database concurrency tests cover the shared stock lock order for transfers and for assembly vs disassembly.

Docs: none — internal lock ordering inside existing transactions; no screen, setting or workflow changes.
