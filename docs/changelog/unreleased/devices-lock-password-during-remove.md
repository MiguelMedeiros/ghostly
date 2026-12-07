---
section: Fixed / Devices
---
- Changing the lock password while removing a device or making a new device secret no longer breaks the active device's
  device set. A device it already broke is not repaired by this update: checking which device is active, renaming and
  adding a device still fail there.
