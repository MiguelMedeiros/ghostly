---
section: Fixed / CLI
---
- `ghostly file save` stopped half-way (Ctrl-C, a service manager's stop or `timeout`, a dropped SSH session) no longer
  leaves a hidden `.ghostly-save-*.partial` copy of part of the file in the folder it was saving to. Nothing removed
  those, so each stopped save of a large file left its bytes there for good.
