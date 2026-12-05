---
section: Fixed / Wallets
---
- A slow Lightning card or Bitcoin wallet source (LND, NWC, Core Lightning) is asked for its balance once at a time: coming back to the app every few seconds, or Retry, while a read was still waiting started another one each time, up to three at once on a source taking 15 s.
