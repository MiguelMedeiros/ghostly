---
section: Fixed / Devices
---
- Removing a device or making a new device secret while another device was checking which device is active no longer
  breaks that device's device set: it reads the new set's record instead of keeping the old one, and checking which
  device is active keeps working there.
