---
section: Fixed / Chat
---
- Typing in the chat list's search no longer reads each long chat's whole history again at every letter. Once a shorter word found nothing in a chat, the longer words that hold it skip that chat, and a letter typed while the shorter word's read is still running waits for it instead of starting a second read beside it. In the browser extension, with a 100,000-message chat, a five-letter word that no chat holds took 13.2 s to answer, with five reads running together; it now takes 5.8 s, with one.
