---
section: Fixed / Devices
---
- Devices: Settings, Network takes no Pkarr relay address and no TURN or STUN server address longer than a device set's
  copy of the network settings holds (2048 characters), and says under the field to use a shorter one. Before, a longer
  one was saved, and then adding a device always failed (the new device refused what the active device sent it), and
  for a Pkarr relay the other devices' copy stopped following the settings. An address saved longer before keeps
  working as saved: only a new or changed one is asked to be shorter.
- CLI: `ghostly settings set relays` with a relay longer than that is refused with code `bad_request` (exit 1), and
  `ghostly settings set iceServers` with a server whose `urls` is longer is refused (exit 1); nothing is changed.
