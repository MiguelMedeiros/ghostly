---
section: Fixed / CLI
---
- A profile restored from a light backup (`profile backup --light`, then `profile restore`) no longer treats a file the
  backup left out as if it were here. `file list` now shows it with `leftOut: true` and `transfer: null` instead of
  `transfer: {state: "done"}`, and `file wait`, `file request`, `file accept`, `file resend` and the other file actions
  refuse it as `file save` does: `not_found` (exit 3), "Not in this backup". Before, `file wait` answered done at once,
  `file request` and `file accept` said "the file is all here", and `file resend` said "it arrived whole". A file still
  coming when the backup was made is asked for as before.
