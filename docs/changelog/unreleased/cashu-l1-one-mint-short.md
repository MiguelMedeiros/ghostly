---
section: Fixed / Wallets
---
- Cashu to Bitcoin Layer 1 with more than one mint: when the mints that pay out on-chain all hold too little, the
  withdrawal now fails with "not enough sats" (naming the most one of them holds) instead of what the last mint tried
  said, such as "This mint can't pay out to Bitcoin directly." although another mint can. A failure at a mint that
  could have paid (unreachable, a minimum) still comes first. `ghostly wallet withdraw-onchain` answers this case with
  error code `refused`, as before.
