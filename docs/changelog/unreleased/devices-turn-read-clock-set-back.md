---
section: Fixed / Devices
---
- A profile on several devices: after the device's clock is set back, the active device checks again that it still holds the profile before it opens a wallet that only one device may open, signs a group's admin change or takes the group's door. Before, its last check counted as recent until the clock caught up (an hour for a clock set back an hour), even if another device had taken over meanwhile.
