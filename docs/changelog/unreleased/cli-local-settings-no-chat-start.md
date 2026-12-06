---
section: Fixed / CLI
---
- One-shot `ghostly settings set` of a setting kept on this device only (`sendTyping`, `autoDownloads`, `serveFiles`, `daemonPresence`, `escrowAutoApproveSats`, `escrowOwnerChat`) no longer reads every saved chat's history first: with 30 chats and 30,000 messages it took 0.54 s and 193 MB instead of the 0.35-0.4 s and 145 MB of `settings get`. No contact hears of these settings; `nick` and the relays still start the chats.
