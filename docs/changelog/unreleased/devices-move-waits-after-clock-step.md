---
section: Fixed / Devices
---
- Moving a profile to another device keeps its own waits when a device's clock is set back or forward during the move:
  a payment going through still stops the move after 30 seconds, "Can't check which device is active" still comes
  after two minutes, the progress keeps updating, and a clock jumping forward no longer stops the move at once as
  stalled. A clock set back used to hold these for as long as it went back, and after the install neither device could
  be used meanwhile.
