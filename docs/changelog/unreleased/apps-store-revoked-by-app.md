---
section: Fixed / Apps
---
- The Apps update check and store refresh no longer test every version a store revoked against every installed app: each
  app reads only the store's entries that name it. With 500 apps and a store revoking 4096 versions of other apps, a check
  took about 285 ms instead of 130, and every Apps page visit paid it.
