---
section: Fixed
---
- With many contacts away, the app and the CLI daemon no longer spend a steady share of a core working out when to read each of them again. An idle daemon with 2,000 contacts away spent about half of its CPU on it, a cost that grew with the square of the contacts; each read now looks at a few dozen of them, as the daemon starts and whether a contact is read every 30 seconds or every few minutes.
