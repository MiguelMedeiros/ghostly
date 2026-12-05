---
section: Fixed / CLI
---
- `payment reclaim constructor` (or `toString`, `__proto__`, any name every object has) answers `not_found` "No
  payment" with exit 3, as for any other id the profile does not keep. Before, it asked the wallet and answered
  `refused` "Nothing to reclaim" with exit 1.
