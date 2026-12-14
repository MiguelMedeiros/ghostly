---
section: Fixed / Apps
---
- Apps: on a profile restored from a backup or moved from another device, an update check that fetches the apps' files again has each open page read the installed apps once, at the end of the check. Before, every page read the whole list once more for each app whose files came back, which held the app for seconds with a few hundred apps.
