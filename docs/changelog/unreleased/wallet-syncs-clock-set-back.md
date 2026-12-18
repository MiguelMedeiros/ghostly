---
section: Fixed / Wallets
---
- A device clock set back (a time correction, a manual change) no longer stops the BDK on-chain and Bark wallets from
  reading the chain and the Ark server, or Bark from renewing coins close to expiry, for as long as the clock went back.
  A Breez fee shown before such a change is no longer paid from an old prepared payment, and a Lightning address
  resolved just before the clock was set forward no longer has to be checked again.
