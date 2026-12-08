---
section: Fixed / CLI
---
- A bot that sends a few hundred texts at once to one chat through the daemon no longer holds the daemon for seconds.
  Each new text read every text still waiting in that chat again, so the work grew with the square of the texts,
  and it ran in one piece: a call on the same daemon went silent for up to 3.5 seconds at 400 texts, and the other
  chats and the socket waited too. A burst now costs about the same per text however long it is, and the daemon
  takes a breath every few texts. The texts go in the same order as before, and a text that waits for the contact's
  room goes as before.
