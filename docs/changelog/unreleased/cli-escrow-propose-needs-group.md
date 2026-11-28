---
section: Fixed / CLI
---
- `ghostly escrow propose` in a 1:1 chat is refused now (exit 1, `bad_request`, `details.chat` and
  `details.reason: needs_group`), before anything is kept or sent. An escrow needs its arbitrator in the chat it is
  proposed in, and a 1:1 chat has room for its two people only: the arbitrator's `escrow join` answered `not_found`
  and the escrow stayed proposed on both sides for good. The refusal names the way: `ghostly group create <name>
  --mesh`, `ghostly group invite` the seller and the arbitrator, and propose in that group. Proposing in a group works
  as before.
