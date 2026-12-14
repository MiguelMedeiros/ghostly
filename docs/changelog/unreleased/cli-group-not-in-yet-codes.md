---
section: Fixed / CLI
---
- A private group you are not in yet answers `refused` to `ghostly group send` (it said `unavailable`) and to `group leave` (it said `engine`, and now refuses before `--yes` is asked, as nothing is deleted; without `--yes` it said `confirm`, exit 5, and now exits 1). A community's knock is left as before. `ghostly group join` of a link to a group you are out of, or whose invitation was taken back, is `refused` instead of `engine`, and an admin's `group leave` with nobody else online `unavailable` (try again once a member is) instead of `engine`, which a bot may take for the engine failing.
