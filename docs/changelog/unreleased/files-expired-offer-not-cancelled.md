---
section: Fixed / Files
---
- A file offer nobody answered for a week, which the sender's app ended first, now reads "The offer expired" on the receiving side instead of "Cancelled by the sender" (one that reached the receiver only later, after it was away, still reads cancelled). The CLI says so too: `ghostly file accept`, `ghostly file decline` and `ghostly file cancel` on it answer "It ended: The offer expired", with `reason: "failed"` and `by: null` in `--json` where they said the contact cancelled it (`reason: "cancelled"`, `by: "contact"`). When the sender's app offers it again, it is now refused as not accepted in time, no longer as cancelled by the contact.
