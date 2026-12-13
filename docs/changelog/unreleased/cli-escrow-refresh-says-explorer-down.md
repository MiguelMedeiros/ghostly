---
section: Fixed / CLI
---
- `ghostly escrow status <escrow> --refresh` that reaches no Esplora explorer now says so: it answers the state stored
  on this device with a `refreshError` (`code` `explorer_unreachable` when the explorer did not answer, `explorer_error`
  when it answered with an error, the `explorer` asked, its `message`, and `lastRefreshedAt` when one last answered),
  and says on stderr that the state was not refreshed. The exit status stays 0. Before, a stopped explorer and one
  that never answered (cut off at the 15 s timeout) both answered the stored state with no sign the refresh failed.
- `ghostly escrow fund`, `release`, `refund`, `arbitrate` and `sweep` with the explorer not answering now answer
  `unavailable` (exit 1, try again later) with `details.reason` `explorer_unreachable` (or `explorer_error`) and the
  explorer in `details.explorer` and in the message. Before, a refused connection answered `engine` with only "fetch
  failed", and a refund said "requires >= 1 confirmation(s) (currently 0)" from the last count stored here while the
  deposit was confirmed on chain: it now says the confirmation count could not be refreshed from that explorer.
