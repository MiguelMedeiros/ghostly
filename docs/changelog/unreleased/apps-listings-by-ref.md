---
section: Fixed / Apps
---
- The Apps page and the update check no longer go through every listing of every store for each installed app: each
  app looks up its own listing. With 50 apps installed by link and 10 stores listing 4096 apps each, the installed list
  took about 7 ms instead of 70, and an update check about 70 ms instead of 145.
