---
section: Fixed / CLI
---
- A contact who calls again while their earlier call still rings here (their app closed or reloaded mid-ring, so its hang-up never arrived) now rings as a new call: the ringing one ends as `missed` (`call.ended`), the new one comes as `call.incoming` with its own id, and `call answer` connects it. A new call that comes while `call answer` is still making its answer is the one that answer connects, on the same call id. Before, the new call was ignored and `call answer` picked up the old one, which never connected. Programs that read the event stream now see `call.ended` (`missed`) and then `call.incoming` for that chat.
