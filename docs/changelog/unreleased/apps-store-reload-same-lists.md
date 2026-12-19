---
section: Fixed / Apps
---
- On the web and the installed web app, the Apps page no longer turns every store's listings into text again each time
  it reads the stores (as it opens, and after each update check or Refresh) to see what changed: a store whose lists are
  the ones it already shows is taken as it is. With 4 stores of 4096 listings that read held the page for about 47 ms,
  and 10 such stores about 140 ms; now under 1 ms.
