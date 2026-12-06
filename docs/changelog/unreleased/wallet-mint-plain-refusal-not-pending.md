---
section: Fixed / Wallets
---
- Ecash a mint refuses with a plain error and no code (such as cdk-mintd's answer for a malformed coin) is refused at once with "The mint did not confirm the ecash". Before, it read "has not answered yet", and the wallet kept the token and sent it to the mint again every 30 seconds for a few minutes.
