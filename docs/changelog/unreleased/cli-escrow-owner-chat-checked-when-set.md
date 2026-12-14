---
section: Fixed / CLI
---
- `ghostly settings set escrowOwnerChat <chat>` now refuses a chat that is not a 1:1 contact of this profile (a typo,
  a group, a short id prefix), says why and how to name the chat, and keeps the owner chat set before. It was taken
  with exit 0, and every escrow fund, release, refund, sweep and arbitrate was refused after that with "ownerChat must
  resolve to an existing non-group 1:1 contact".
