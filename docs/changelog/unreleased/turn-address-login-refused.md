---
section: Fixed / Settings
---
- Settings > Network, `ghostly settings set iceServers` and a device's network settings refuse a TURN or STUN address with a user or password in it (`turn:alice:secret@turn.example.org:3478`): "Leave the user and password out of the address", which go in the server's username and credential. Before, it was saved, and Chrome, Safari and the Desktop's web view refuse such an address and with it every WebRTC connection, so calls and files stopped; `ghostly settings get` also printed the password. A server saved that way before is left out of connections.
