---
section: Fixed / Calls
release: 1.18
---
- In a group's call without a call node, a member who joins again and again with a new session each time no longer makes everyone else in the call make a new connection to each one, with an offer or answer and its candidates. In a community those signals used up each member's own rate, so their real call signals were dropped. Each member now makes at most two new connections to one person every 10 seconds, and connects to their last session once the 10 seconds pass.
