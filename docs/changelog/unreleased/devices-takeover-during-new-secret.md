---
section: Fixed / Devices
---
- Taking over on a device while the active device removed a device or made a new device secret no longer breaks that
  device's device set: the takeover writes nothing, the device stays on standby in the new set, and Take over can be
  tried again.
