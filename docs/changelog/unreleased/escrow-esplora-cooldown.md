---
section: Fixed / Wallets
---
- A Protected Payment no longer waits on the same dead block explorer call after call. An explorer that timed out,
  could not be reached, or answered "too many requests" or a server error is asked after the others for 2 minutes,
  so the next checks of the escrow go straight to the one that answered. It is still asked when no other answers.
