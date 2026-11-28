---
section: For developers / Groups
---
- WISP 903 and `@ghostly/core` specify and verify admin-signed epoch checkpoints (`createCommunityCheckpoint`, `verifyCommunityCheckpoint`, `verifyCommunityChainFromCheckpoint`, `verifyCommunityChainFromCheckpointPaced` and `CommunitySession` compaction), lifting the 2,048-commit lifetime ceiling on `group-community/1` chains while keeping verification bounded to the genesis delegation chain and uncompacted tail commits.
