---
section: Fixed / Wallets
---
- Protected Payments in groups and 1:1 chats now buffer and apply protocol messages that arrive out of order across peer links or after coming back online (such as a second participant's contract signature arriving ahead of the third participant's join, or joins and rulings arriving ahead of the proposal), instead of leaving the contract stuck on waiting for keys or showing raw protocol text in the chat.
