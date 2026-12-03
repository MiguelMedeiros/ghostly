---
section: Fixed / Wallets
---
- A Protected Payment deposit you confirm never pays a higher miner fee than the one its approval showed: when the wallet prices it higher by the time you confirm, nothing is sent and the approval asks again with the new fee. A lower fee still goes out. `ghostly escrow fund --confirm` takes the fee shown as `--max-fee <sats>` (its refusal names the value); without it, the deposit goes at the fee the wallet asks then, as before.
