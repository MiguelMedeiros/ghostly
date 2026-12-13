---
section: Fixed / CLI
release: 1.18
---
- In a community, `group show`, `group list` and the socket's group view now mark a member whose signed leave this profile holds, until a hub commits it, with `leaving: true`. Before, that member read like any member offline, `{"role": "member", "online": false}`, though `group admin` does not hand them the role, so a bot could not tell which member to leave out. Members not leaving carry no `leaving` field.
