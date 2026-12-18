---
section: Fixed / Apps
---
- A contact's shared app opened in Ghostly on the web whose page never reads a stream of updates (server-sent events) it asked for now gives that request's place back after 30 seconds. Before, a quiet stream it left unread held one of the app's places for 10 minutes, and one that got a little data every few minutes held it for as long as the app stayed open.
