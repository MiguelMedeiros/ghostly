---
section: For users / CLI
release: 1.21
---
- `ghostly call join <group>` brings the daemon into a private group's call: one audio socket, on which a program hears every other member mixed and speaks to all of them, audio only. `call hangup`, `call flush`, `call pipe` and `call list` take a group's call, and `listen` says `group.call.joined` and `group.call.left` when a member comes into or leaves a group's call.
