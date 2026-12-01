---
section: Fixed / CLI
---
- `ghostly escrow propose` now takes the engine's own limits and says them in its help: `--timelock-blocks` 0 to 52560 (it said and took up to 65535) and `--min-confirmations` 1 to 144 (it took 0). A value outside them is refused at once with that range (`bad_request`), instead of by the engine in other words.
- `ghostly escrow propose --network` refuses Mainnet however it is written (`Mainnet`, ` mainnet `, `MAINNET`, `Bitcoin`) as Mainnet (`refused`, reason `mainnet_disabled`), as it did for `mainnet`; those spellings were `bad_request` with reason `unknown_network`. The test networks keep working in any case.
- `ghostly settings set escrowAutoApproveSats` names its range (0 to 2100000000000000 test sats) when a value is past it, as a `usage` error (exit 2) like the setting's other refusals; it was `engine` (exit 1) with words that did not name the cap. Over the socket, `settings.set` answers `bad_request` with the same range.
