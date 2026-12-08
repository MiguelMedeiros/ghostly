---
section: Fixed / CLI
---
- A CLI command no longer sometimes spends 5 extra seconds at full CPU before it exits (a `ghostly chat history` of 0.6 s took 5.8 s, run after run on some profiles). Its store left a write waiting behind reads that had already finished, so the last write of the command (the mark that says it stopped cleanly) waited until the store gave up at close and was lost. The next start then took that run for a crash.
