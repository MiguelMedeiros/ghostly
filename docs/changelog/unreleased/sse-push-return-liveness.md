---
section: Fixed / Relays
---
- Coming back to the app on a self-hosted Pkarr relay reached over SSE (a reverse proxy that does not pass WebSocket) no longer leaves new messages and status updates unread for over a minute when the connection died silently while the app was away: the client now gives the kept stream until the relay's next keepalive is due (at least 5 seconds) to send anything, and opens it again otherwise, as it already did on WebSocket. In a loopback test where the connection died while the app was away for 31 seconds, a record published just after coming back arrived after 5 seconds instead of 44.
