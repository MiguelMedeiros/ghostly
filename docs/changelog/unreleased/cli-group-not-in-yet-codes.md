---
section: Fixed / CLI
---
- A group you are not in yet answers `refused` to `ghostly group send` (it said `unavailable`) and to `group leave` (it said `engine`, and now refuses before `--yes` is asked, as nothing is deleted). `ghostly group join` of a link to a group you are out of, or whose invitation was taken back, is `refused` instead of `engine`, and an admin's `group leave` with nobody else online `unavailable` (try again once a member is) instead of `engine`, which a bot may take for the engine failing. The exit status stays 1.
