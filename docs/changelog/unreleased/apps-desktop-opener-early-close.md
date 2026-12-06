---
section: Fixed / Apps
---
- Desktop: an app window that closes before `app_open` finishes returning its label now stops immediately with its close reason and lets the next `Open` create a fresh window, instead of staying registered as running for the 15 s start timeout.
