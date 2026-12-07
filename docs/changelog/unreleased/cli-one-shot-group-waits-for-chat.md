---
section: Fixed / CLI
---
- Without a daemon, `ghostly group accept <group>` (an invitation that came over a 1:1 chat) and `ghostly group invite
  <group> <chat>` work with the contact online. They called before the 1:1 chat had connected and were always
  refused: accept with "The contact who invited you is not connected. Try again when they are." (`engine`, exit 1),
  invite with "This contact is not connected right now. Invite them when they are online." (`unavailable`, exit 1).
  They now wait up to 30 s for that chat, then accept (`{"group": "<id>"}`) or invite (the group's view), exit 0.
  An invite right after the chat connected also waits, within those 30 s, for the contact's app to say it takes part
  in groups, instead of being refused with "Their app does not take part in groups: they need an updated Ghostly
  first." (`refused`, exit 1); an app that never says so is refused with that message after the wait.
- When the chat does not connect within 30 s (the contact's app is closed), they answer with the same code and exit
  as before and a new message: `Chat <chat id>, which the invitation came over, did not connect within 30 s, so it was
  not accepted: ghostly chat wait <chat id> --until live waits for it, then accept again, or keep this profile online
  (ghostly daemon --detach)` (`engine`, exit 1), and `Chat <chat> did not connect within 30 s, so no invitation went
  out: ghostly chat wait <chat> --until live waits for it, then invite again, or keep this profile online (ghostly
  daemon --detach)` (`unavailable`, exit 1). A chat kept on DHT only is refused at once, as before, and a daemon
  answers as before.
