---
section: Fixed / Wallets
---
- The Testnet Bitcoin wallet (Signet, Mutinynet) prices a send at the fee estimate for about 24 blocks, at most 10 sat/vB, instead of the 3-block estimate. When spam pushed Signet's short-target estimate to thousands of sat/vB, a Send or an escrow deposit from the wallet was refused as over its fee limit or as short of sats.
