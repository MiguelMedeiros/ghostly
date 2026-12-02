---
section: Fixed / Relays
---
- A self-hosted Pkarr relay spends less CPU when its clients reconnect at once (after a restart or a network change): it now builds each record's push frame once for all of that record's subscribers, instead of once per subscriber in both the WebSocket and the SSE form. With 500 clients of 64 keys each, connecting and getting their records takes about a fifth less of the relay's CPU, and 250 of them reconnecting about a third less, with the longest wait of the relay's other work down from 110-120 ms to 60-95 ms. Clients get the same bytes as before.
