---
section: Fixed / Calls
---
- A TURN or STUN server written with a user and password in its address (`turn:alice:secret@turn.example.org:3478`) no longer breaks every call and WebRTC connection: Settings > Network and `ghostly settings set iceServers` refuse it with "Leave the user and password out of the address" (they go in Username and Credential). One saved before is left out of calls, so the other servers serve them again, and `ghostly settings get` prints its address without the user and password. Before, the browser refused every connection made with it in the list.
