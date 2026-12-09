---
section: Fixed / Relays
---
- When a device clock that ran ahead is set back (an NTP step or turning on automatic date and time), tripped Pkarr relay circuit breakers, their 15-second all-down recovery probes, and 1:1, call, device-handoff, and group mention wake-up limiters now shift their timestamps back with the clock instead of holding relays and wake-ups back for the length of the step.
