---
section: Fixed / CLI
release: 1.17
---
- `ghostly escrow join`, `status`, `fund`, `release`, `refund`, `arbitrate` and `sweep` check `--esplora` as `escrow propose` does (https, or http on this machine; no credentials, query or fragment; a local one for regtest) and refuse a bad one (`bad_request`, the same words). They kept any text as the escrow's Esplora, even `escrow status` without `--refresh`, and the escrow then stopped following its deposit and settlement: a funding with 2 confirmations still read `joined`.
