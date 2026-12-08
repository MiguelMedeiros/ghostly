---
section: Fixed
---
- With many contacts away, the app and the CLI daemon no longer spend a steady share of a core working out when to read each of them again. An idle daemon with 2,000 contacts away spent about half of its CPU on it, a cost that grew with the square of the contacts; it now grows with them at most.
