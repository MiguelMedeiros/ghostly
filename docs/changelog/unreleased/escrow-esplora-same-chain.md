---
section: Fixed / Chat
---
- An escrow on Signet or Mutinynet no longer asks the other network's block explorer when its own one is down. Mutinynet is a chain of its own, so that explorer had never seen the escrow: the escrow card showed it unfunded (or a spent one unspent), and a transaction sent then went to the wrong network. Signet now falls back to blockstream.info's Signet explorer, and Mutinynet, which has one public explorer, reports that explorer's error instead of an answer from the other chain.
