---
section: Fixed / Identities
---
- Two lookups of the same DID at once (two cards in a chat, or two proofs of one did:web checked together) no longer fail with "This operation was aborted" when the first one is closed or runs out of time: the other looks the DID up again on its own.
