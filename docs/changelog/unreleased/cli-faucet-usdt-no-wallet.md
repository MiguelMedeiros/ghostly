---
section: Fixed / CLI
---
- `ghostly wallet faucet usdt` on a profile with no Testnet USDT wallet now answers code `refused` (reason `no_wallet`) with the command that makes one, `ghostly wallet create usdt`, as the Cashu faucet does. Before, it answered code `engine` "Unlock your USDT wallet or wait for it to connect". A USDT wallet that is there but locked or still connecting keeps that answer.
