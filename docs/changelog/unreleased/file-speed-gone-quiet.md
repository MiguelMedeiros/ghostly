---
section: Fixed / Everywhere
---
- A file whose bytes stop moving (the connection gone quiet, a relay down) no longer keeps showing the speed and time left it had: they leave after a few seconds with nothing, and come back, measured afresh, once it moves again. Before, the bubble and `ghostly file list` kept the old speed for a minute, until the file read as stuck.
