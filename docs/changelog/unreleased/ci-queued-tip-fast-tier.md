---
section: For developers / Tests
---
- A ready pull request with `queue` at its base's tip runs only CI's fast tier when other pull requests are already in line: the merge train boards it with them, and their batch's full run is the gate, so its own full run was only cancelled (about 550 runner-minutes in six busy hours). Alone in line at the tip it still runs everything, and lands on that run.
