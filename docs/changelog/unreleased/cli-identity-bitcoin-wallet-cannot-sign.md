---
section: Fixed / CLI
---
- `identity add bitcoin` with a wallet that cannot sign for the address (Bitcoin Core, Electrum or Trezor Suite and a
  `bc1q…` address) is refused as `unavailable` (exit 1) with the wallet's reason and the `--signer` ids that can sign
  for it, and keeps no draft. It answered a draft, exit 0, whose last step said to finish it with a signature no step
  had made. Electrum's steps for a legacy address now say to copy the signature and keep it for `identity complete`,
  not "paste it for the last step".
