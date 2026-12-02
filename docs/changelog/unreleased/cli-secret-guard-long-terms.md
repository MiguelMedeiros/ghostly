---
section: Fixed / CLI
---
- `ghostly escrow propose --terms-file` with terms of several MiB in one run (hex, base64, or one long word) is read by
  the secret guard and answered, instead of failing with an internal error ("Maximum call stack size exceeded"). The
  guard reads such a text in one pass: 6 MiB of short words takes about a third of a second, where it held the daemon
  for 1 to 6 s. What it asks about is unchanged, a Cashu token of any length included, and a seed or a token at the
  end of the terms is still found. The app's message composer reads with the same guard.
