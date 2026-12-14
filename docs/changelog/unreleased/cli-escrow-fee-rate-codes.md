---
section: Fixed / CLI
---
- `ghostly escrow release`, `refund`, `arbitrate` and `sweep` with a `--fee-rate` under 1 sat/vB now fail as `refused` (exit 1) with `details.reason: fee_below_relay_floor`, the reason the engine gives, instead of `bad_request`. A rate the engine itself refuses as under the relay floor is `refused` too; before, it came out as `bad_request`.
- `ghostly escrow fund` no longer offers `--fee-rate`: the connected wallet sets the deposit's fee, and the rate given was never used. The option is now an unknown option (usage error, exit 2), and `feeRate` on the `escrow.fund` socket method is refused as a key it does not take (`bad_request`). Use `--max-fee <sats>` with `--confirm` to cap the deposit's fee.
