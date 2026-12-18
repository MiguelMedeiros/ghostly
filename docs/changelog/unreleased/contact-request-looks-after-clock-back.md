---
section: For developers
---
- The engine's contact link request (the requester's side, not in the app yet) keeps being looked after when the device clock is set back (an NTP step, or automatic date and time turned on): a look every 10 minutes and the request published again every hour, as with no step, across a restart too. Before, nothing went out for as long as the step (a day for a one-day correction): a knock someone else's write dropped stayed dropped, and a request the owner saw or a link turned off went unnoticed.
