---
section: For developers / Tests
---
- A ready pull request with `queue` at its base's tip no longer runs only CI's fast tier because of pull requests in line whose CI is red: the merge train never boards those until a re-run or a push, so it rode no batch, and waited for the train to rebase it and run everything (an hour for one on 2026-11-30). It counts only the ones that can board.
