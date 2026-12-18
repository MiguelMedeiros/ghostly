---
section: Fixed / Apps
---
- A running Mini-App's calls (its saved data, its files) no longer read every revocation your profile keeps from storage
  again at each call: with 64 kept for that app a call took about 3 ms instead of 0.3, and up to 7 ms with the list full.
