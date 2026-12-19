---
section: Fixed / CLI
---
- `profile restore` of a backup whose person is still a profile in the same home is now refused with code `confirm`
  and exit status 5, as every other refusal that a flag lifts (`--yes`, `--force`, `--confirm-real`, `--grant`); here
  `--copy` restores it anyway. Before, it was code `refused` with exit status 1, which a script that retries with the
  flag on exit 5 read as a failure. A script that checked for exit 1 or `refused` there now gets exit 5 and `confirm`.
  The `--json` shape (`{"error":{"code","message","details"}}`), `details.reason: "same-profile"`, `details.profiles`
  and the message are unchanged. The second of two restores of one backup run at once is refused the same way.
