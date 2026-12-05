---
section: Fixed / Chat
---
- Turning Fallback on in a chat's Connection panel while the transport chosen for it waits ("On DHT · waiting for
  Iroh", with Iroh's relay out of reach) works: another transport can carry the chat meanwhile. It was refused with
  "Transport unavailable" and the chat stayed off live. The CLI's `engine.call` of `setTransportPreference` with the
  chat's chosen transport and only Fallback changed is taken the same way now, instead of that refusal.
