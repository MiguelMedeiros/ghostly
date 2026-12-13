---
section: Fixed / CLI
---
- `identity complete` of a draft that a later in-app `identity add` (a NIP-46 signer, Pubky) pushed out of the
  daemon's four now answers code `not_found`, exit 3, with "No such draft here: it is kept by the daemon that made it,
  for 30 minutes and while fewer than 4 newer ones wait", as for any draft the daemon no longer keeps, and `identity
  cancel` of it says the same. Before, the in-app proof's draft counted in the engine's four but not in the CLI's, so
  the oldest two-step draft, minutes old, answered code `engine`, exit 1, "This proof was started too long ago. Start
  again.", on every retry. The in-app `identity add` drops it at once now, the same oldest one the engine drops.
