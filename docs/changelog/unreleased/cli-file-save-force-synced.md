---
section: Fixed / CLI
---
- `ghostly file save --force` puts the new file's bytes on the disk before it takes the old file's name, as `profile backup` does. Before, a crash or power loss just after the save could leave the file it replaced empty or cut short.
