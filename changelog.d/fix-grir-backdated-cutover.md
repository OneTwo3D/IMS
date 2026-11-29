### GR/IR cut-over: a back-dated movement on an already-reclassed order no longer leaves a residual (accounting)
- The per-order pre-cut-off marking skips any order that already has a movement reclassed under a real GR/IR journal. A supplier invoice dated before the cut-off but entered after go-live (or goods received after it, the other way round) now posts through the normal path, dated the cut-off day, so the GR/IR amount already posted clears instead of staying open for good.
- The pre-cut-off WARNING activity now lists the orders it marked.
- Installation guide: undoing a pre-cut-off marking while the same cut-off is in force just marks the movements again; the "no cut-off posts every unconsumed movement" sentence is limited to when the hold is not enforced.
