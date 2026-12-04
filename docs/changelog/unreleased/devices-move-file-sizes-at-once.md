---
section: Fixed / Devices
---
- Moving a profile with many files to another device no longer waits on each file's size one at a time: the device it
  leaves lists 1,000 files in about 0.35 s instead of 2 s, at Move, at the first copy and again at the last one, while
  the profile is usable on neither device.
