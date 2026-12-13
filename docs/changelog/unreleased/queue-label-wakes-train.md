---
section: For developers / Tests
---
- Adding `queue` or `queue:priority`, or taking `queue:hold` off, starts the merge train again. Since 2026-12-02 GitHub refuses to start `pull_request_target` on a public repository, so every label run ended in startup_failure. A queued green pull request then waited for another CI run to end, for the schedule or for a manual run: 51 minutes for one on 2026-12-03. The label now goes through `queue-label.yml`, a `pull_request` run that holds nothing, and the train starts when that run ends.
