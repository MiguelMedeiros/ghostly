---
section: Fixed / CLI
---
- A contact's app opened with `service open` copies an upload once, and no longer keeps the received pieces in memory while its answer is still coming (an event stream, a large download).
