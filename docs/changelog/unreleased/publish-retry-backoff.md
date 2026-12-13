---
section: Fixed / Everywhere
---
- With every Pkarr relay out of reach (a captive portal, a firewall, a self-hosted relay down), a chat no longer tries
  to publish again every 4 seconds for as long as the outage lasts: it tries when the relays are next asked (every 15
  seconds while all of them are down), and relays that answer but refuse it get it less and less often, at most a
  minute apart. A relay that answers again, the network coming back and a new message still make it try at once. An
  idle CLI daemon with 400 chats spent 3.5% of a core on these tries.
