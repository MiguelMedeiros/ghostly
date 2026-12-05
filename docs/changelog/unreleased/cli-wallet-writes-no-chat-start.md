---
section: Fixed / CLI
---
- One-shot `ghostly wallet receive`, `wallet faucet`, `wallet redeem`, `wallet add-mint`, `wallet create` and `pay` without `--chat` no longer start every saved chat first: with 10 chats saved each made 32 relay requests and took 0.2-0.3 s more, even to say there was no wallet. None of them tells a chat anything; `pay --chat` still starts the chat it names.
