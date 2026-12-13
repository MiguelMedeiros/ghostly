---
section: For developers / Tests
---
- A merge train batch that closes without landing (one aboard left the line, `dev` moved, a batch too many) now has its CI run cancelled. Closing it cancelled nothing, so the run went on to its end beside the next batch's: in the week to 2026-12-12, 2,238 runner-minutes (177 on macOS) ran after 119 batches had closed, and 14 of those runs ended red on their gone merge ref.
