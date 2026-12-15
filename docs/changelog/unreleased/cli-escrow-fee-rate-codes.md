---
section: Fixed / CLI
---
- The `escrow.release`, `escrow.refund`, `escrow.arbitrate` and `escrow.sweep` socket methods refuse a `feeRate` under 1 sat/vB as `refused` with `details.reason: fee_below_relay_floor`, the reason the engine gives, instead of `bad_request`. When the engine itself refuses a rate as under the relay floor, `ghostly escrow release`, `refund`, `arbitrate` and `sweep` now say `refused` too; before, they said `bad_request`.
- `ghostly escrow fund` no longer offers `--fee-rate`: the connected wallet sets the deposit's fee, and the rate given was never used. The option is now an unknown option (usage error, exit 2), and `feeRate` on the `escrow.fund` socket method is refused as a key it does not take (`bad_request`). Use `--max-fee <sats>` with `--confirm` to cap the deposit's fee.
