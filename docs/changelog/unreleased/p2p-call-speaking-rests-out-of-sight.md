---
section: Fixed / Calls
release: 1.18
---
- In a group's call without a call node, who is speaking is no longer measured while nobody can see it: with the app minimised, its tab in the background or the lock screen over the call, each voice in the call kept its own audio analyser running five times a second and every change of speaker drew the hidden call window again. With seven others in the call that was about 7% of a CPU core for the whole call. The speaking marks come back as soon as the call is in sight.
