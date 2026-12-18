---
section: Fixed / Transports
---
- On Desktop, a chat whose Iroh relay can't be reached no longer floods the network with DNS lookups. Before, each open chat looked up the relay's name about 7 times a second for as long as the relay stayed out of reach, so on some networks the lookups alone overloaded the firewall. Now every chat shares one answer per name for a minute, and after a lookup that fails or never comes back, the next one waits 1 second, then longer each time, up to a minute.
