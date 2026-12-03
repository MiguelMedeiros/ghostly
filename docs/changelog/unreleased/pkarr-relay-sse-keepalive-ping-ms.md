---
section: Fixed / Relays
---
- A self-hosted Pkarr relay with `GHOSTLY_RELAY_PING_MS` set above 30 seconds no longer makes its SSE clients (behind a reverse proxy that does not pass WebSocket) reconnect when nothing is wrong. The app takes an SSE stream that stays silent for longer than that as dead: with 90 seconds, every client reconnected every 75 seconds and was sent its records again, and with 60 seconds a healthy stream was reopened about 35 seconds after each return to the app. The relay now writes its SSE keepalive at least every 30 seconds, whatever that setting.
