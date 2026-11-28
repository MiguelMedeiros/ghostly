---
section: Fixed / Calls
release: 1.18
---
- In a community's call without a call node, a member who sends join after join no longer makes everyone in the call send the whole community a heartbeat for each one. Those answers used up the senders' own rate, so their connection signals were dropped. Each member now answers someone new at most once a second.
