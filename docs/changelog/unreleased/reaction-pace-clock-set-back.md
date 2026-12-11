---
section: Fixed / Chat
---
- Reactions and pins sent quickly just before the device's clock was set back (a time sync, a clock fixed by hand) no longer wait for as long as the clock went back. A contact's reactions and pins past the rate limit at that moment are taken again once the usual 10-second window has passed, not an hour later when the clock went back an hour.
