---
section: Fixed / Apps
---
- A contact's shared app opened in Ghostly on the web that streams its updates (server-sent events) keeps its stream open while the app waits for the next one, as a browser does. Before, a stream quiet for 30 seconds was cut, the app reconnected and could miss what its server sent in between.
