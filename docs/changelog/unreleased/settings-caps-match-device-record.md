---
section: Fixed / Devices
---
- Devices: Settings, Network takes no more than a device set's copy of the network settings holds: at most 16 Pkarr
  relays (each counted once) and a push relay address of at most 2048 characters, said under the field. Before, more
  were saved, and then adding a device failed and the other devices' copy stopped following the settings. Settings
  saved over these before keep working as saved, the Read relays and Hide my IP switches and the Save of another field
  included: only a changed list or address is asked to come under.
- CLI: `ghostly settings set relays` with more than 16 relays and `ghostly settings set iceServers` with more than 8
  servers are refused with code `bad_request` (exit 1), `relays: use at most 16 Pkarr relays` and `iceServers: use at
  most 8 ICE servers`, and nothing is changed; `--json` gives the same code and message. Before, both were taken with
  exit 0.
