---
section: Fixed / Apps
---
- In Ghostly Browser, the Apps page no longer has every store's whole lists sent over again each time it reads the
  stores (as it opens, and after each update check, Refresh, Add or Remove): it names the lists it already shows, and a
  store whose lists are still those comes without them. With 4 stores of 4096 listings and 4096 removals each, every
  read sent 7.6 MB and spent about 44 ms turning it into text and back; now 1.6 KB.
