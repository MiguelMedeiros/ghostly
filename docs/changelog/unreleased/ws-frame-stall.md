---
section: Security
---
- In `ghostly` (the command line) and its daemon, a relay or server it connects to can no longer freeze it with a flood
  of tiny WebSocket frames or a small compressed message that unpacks into gigabytes (`ws` 8.23.4).
- On the Linux desktop app, a bad D-Bus message can no longer cut the app off from the system's messages or use up its
  memory (`zbus` 5.19.2 and `zvariant` 5.15.2).
