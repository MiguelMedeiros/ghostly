---
section: Fixed / Identities
---
- A contact identity's public profile (name, picture) is read again after the device's clock is set back. Before, the copy kept from before the change counted as newer than now, so no read happened until the clock got back to that time, and a profile that failed to load stayed failed.
