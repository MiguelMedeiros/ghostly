---
section: Fixed / Connections
---
- Leaving DHT only right after choosing it (Automatic or a transport picked from the chat's Connection menu, or `chat disconnect --hold` followed by `chat connect`) while the app was still closing its Iroh or HyperDHT listeners no longer leaves the chat stuck on "connecting": the earlier DHT-only choice finished last and kept telling the contact to stay on the DHT, so the live connection never came up until the app was restarted.
