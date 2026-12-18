---
section: Fixed / Groups
---
- Leave group and Delete group now say when a message you deleted for everyone has not reached the members yet (nobody was online). Leaving then drops that delete with the group, and the members keep the message; before, nothing said so.
- Contract change for scripts: in `engine getState` (and `engine.call` on the CLI's socket), each entry of `groups[]` may carry `removalsPending`, a number: while you are in the group, how many of your messages deleted for everyone no member (or hub) has taken yet. It is absent when there are none, so a script that reads the group's fields by name is unaffected; one that compares a group's whole entry sees the new field. A delete kept from before this version counts as reached.
