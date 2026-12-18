---
section: Fixed / Apps
---
- An app whose publisher lists more than 64 revocations of it no longer rewrites the profile's kept revocations at every update check: the first check keeps the last 64 it reads and later checks write nothing, while one the publisher adds later is still kept.
