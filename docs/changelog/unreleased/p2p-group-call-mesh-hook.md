---
section: For developers / Calls
release: 1.18
---
- `useP2PGroupCall`: the runtime of a group call with no call node, where each two people in it connect directly (up to 8 in all). It gives the call window the same `GroupCall` as a node's call, with the camera, the screen and the screen's sound shared at the same time, the camera's bitrate lowered as people come in, ICE restarts, and no call at all under Hide my IP without a TURN server. Not on any screen yet.
