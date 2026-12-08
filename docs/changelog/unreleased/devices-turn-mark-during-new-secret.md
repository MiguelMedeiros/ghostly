---
section: Fixed / Devices
---
- Removing a device or making a new device secret just as another device finished checking which device is active no
  longer breaks that device's device set: what it read of the old set is not kept on the new one. A device it already
  broke is not repaired by this update: checking which device is active still fails there.
