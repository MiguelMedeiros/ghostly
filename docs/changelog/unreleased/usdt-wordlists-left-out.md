---
section: Fixed / Wallets
---
- The USDT wallet's code is a third smaller (about 66 KB less to download in the web app, 194 KB less in the browser extension's package): it no longer carries the BIP39 word lists of nine languages other than English, which the wallet never reads (its seed is made from the English recovery phrase before the wallet library sees it).
