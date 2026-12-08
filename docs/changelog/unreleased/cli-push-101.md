---
section: Fixed / CLI
---
- A wake-up push the CLI sends to another device no longer waits forever when the push service replies 101: it is
  refused at once, as a held item's or an identity's read already is. Before, the push's own 10-second limit did not
  end it.
