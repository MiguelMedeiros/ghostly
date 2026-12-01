---
section: Fixed / CLI
---
- A CLI daemon no longer reads a long chat's whole history at every start: the receipt of the last text it sent on
  the DHT, said again at each start, no longer counts as a change to that chat. At 100,000 messages a start took 0.8 to
  1.8 s and 375 MiB, now 0.4 s and about 150 MiB.
