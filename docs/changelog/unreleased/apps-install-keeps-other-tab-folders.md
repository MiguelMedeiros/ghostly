---
section: Fixed / Apps
---
- Apps: Install on a screen opened before another tab installed the same version, or Update on a screen drawn before another tab accepted that update, no longer clears the files and folders that tab picked for the app since. Only an Install or Update that newly grants files starts with no picked files, as before. For developers: the engine's `appInstall` and `appUpdateAccept` answers (`ghostly engine appInstall`, `ghostly engine appUpdateAccept`) carry `granted`, the permissions that call newly gave the app (`[]` when it granted nothing new).
