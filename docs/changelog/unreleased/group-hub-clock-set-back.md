---
section: Fixed / Groups
---
- In a private group of more than 16 members, an app that relays for the others (a desktop or an always-on CLI) keeps doing so when its device clock is set back (an automatic time correction, a wrong date put right). It used to stop for as long as the clock went back: members stopped counting it as a relay, and those coming back that asked it got no answer. A member whose clock is set back likewise keeps looking for its relays and asking them to take it.
