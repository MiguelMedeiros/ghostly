---
section: Fixed / Apps
---
- An app's `storage.keys` answers now count against its 16 MiB a second by their UTF-8 bytes, as WISP 1200 and every other answer do: keys in Chinese, Japanese, Korean or with emoji were counted at about a third of their size.
