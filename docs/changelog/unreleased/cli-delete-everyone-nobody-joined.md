---
section: Fixed / CLI
---
- A one-shot `ghostly message delete <chat> <message> --everyone` in a chat nobody joined yet answers at once with exit 0, `confirmed: false` and a `note` field saying the removal goes once they join. For a message sent again with `message retry`, it waited its whole 30 s and then failed as timed out (exit 4), which a script retries, though the message was already deleted here.
