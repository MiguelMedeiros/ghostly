---
section: Fixed / CLI
release: 1.18
---
- CLI: `ghostly group admin` to a community member who has just left, while no hub has taken their leave yet, answers `refused` (exit 1, as before) naming the member, with their key in `details.member`, so a bot picks someone else. It answered `engine`, as if the engine had failed.
