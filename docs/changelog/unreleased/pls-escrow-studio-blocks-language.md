---
section: Fixed / Apps
---
- PLS Escrow Studio's timelock (in blocks) and minimum confirmations fields read numbers the app language's way, like
  its sats fields: `1.000` blocks typed in Portuguese or Spanish is a thousand, not a 1-block timelock, and in English
  it is refused with a hint under the field instead of being read as 1.
