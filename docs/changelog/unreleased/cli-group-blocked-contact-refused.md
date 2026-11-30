---
section: Fixed / CLI
---
- `ghostly group invite` to a contact you blocked, and `ghostly group accept` of a blocked contact's invitation, are now refused with nothing sent: the error is `refused` (exit 1) with `details.reason` `contact_blocked`. Before, `group invite` sent the invitation and `group accept` answered done for an accept that never went. A script that invites or accepts through a blocked contact's chat now gets this error. `group show` marks such an invitation with `"blocked": true`, and `group auto` no longer accepts invitations over a blocked contact's chat.
