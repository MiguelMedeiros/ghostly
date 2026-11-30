---
section: Fixed / Everywhere
---
- A contact's shared app and a received file decode their chunks with the browser's own base64 reader where it has one, about 8 times faster (32 MB went from about 200 ms to 25 ms of the page's time).
