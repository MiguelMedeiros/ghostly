---
section: Fixed / Devices
---
- A forced takeover that lost while another device removed a device or made a new device secret no longer leaves this
  device unable to read its turn or force a takeover again, nor shows the removed device as the active one: the other
  device's record at the old address is not kept on the new device set.
