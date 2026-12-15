---
section: Fixed / Chat
---
- Flipping Fallback in a chat's Connection panel while a transport picked out of DHT only still waits for its listener
  (Iroh with its relay out of reach) is refused before anything is saved, with "This transport isn't available right
  now" in the app's language. It was refused in English ("Transport unavailable in this runtime") in every language,
  and saved all the same: after a restart the chat ran with the other Fallback. Once the pick lands, the switch works
  as before. `ghostly engine setTransportPreference` on such a chat now answers "Transport unavailable" (it failed
  before too, with "Transport unavailable in this runtime", after saving the Fallback).
