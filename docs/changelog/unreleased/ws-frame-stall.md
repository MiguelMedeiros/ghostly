---
section: Security
---
- In `ghostly` (the command line) and its daemon, an Iroh relay that a contact uses can no longer freeze it by sending a
  message in a flood of tiny pieces (`ws` 8.23.4).
- On the Linux desktop app, a bad D-Bus message can no longer cut the app off from the system's messages or use up its
  memory (`zbus` 5.19.2 and `zvariant` 5.15.2).
