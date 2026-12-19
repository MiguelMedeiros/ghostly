---
section: Fixed / Relays
---
- A self-hosted HyperDHT or Pkarr relay that closes a client for a message past its largest size or sent in too many fragments now says so in its log, naming the limit and the setting that moves it (`dropped message size: 262144 bytes in one message (GHOSTLY_RELAY_PAYLOAD_BYTES)`, `refused ws message fragments (16 fragments a message)`). Before, the HyperDHT relay logged it as `dropped socket error`, the line of a broken connection, and the Pkarr relay logged nothing. Both READMEs now list the fragments setting each relay reads, `GHOSTLY_RELAY_MESSAGE_FRAGMENTS` and `GHOSTLY_RELAY_WS_MAX_FRAGMENTS`.
