---
section: Fixed / CLI
---
- `ghostly wallet list` no longer answers an old balance for a Bitcoin wallet or a Lightning card (NWC, LND, Core
  Lightning, Breez, Fedimint) that it has not read now. Run without a daemon on a profile a daemon had run, it said
  the balance that daemon last read, as `connecting`, and right after it connected but before its first read, 0 as
  `ready`. Such a balance is now `null`, with `status` `connecting`, `reading` or `error`, as the app's total shows
  "?" for it. The Lightning card through the Cashu mints still answers the Cashu balance.
