---
section: Fixed / Relays
---
- Settings > Network no longer says "Saved" for two Pkarr relays pasted on one line with a comma, or a relay address with a comma or another character no host name has: it says "Not a relay address" with the line as you typed it, so you can put each relay on its own line. Before, the line was saved as one relay that never answered and the second relay was lost. `ghostly settings set relays` (and the socket's `settings.set`) refuses the same lines (exit 1, `bad_request`, "relays: not a relay address: …"), where it saved them before; an http(s):// line refused for another reason, such as a bad port, now gets "relays: not a relay address: …" instead of "relays: use an https:// relay address: …" (still exit 1, `bad_request`).
