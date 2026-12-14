---
section: Fixed / Chat
release: 1.19
---
- Choosing Iroh in a chat's Connection panel while the chat is on DHT only and Iroh's relay is out of reach now says the Iroh relay could not be reached and to check the Iroh relays in Settings, Network, in the app's language, instead of only that the transport isn't available right now. `ghostly engine setChatTransport` answers that case with the reason Iroh failed to start (`Iroh relay unreachable`) instead of `Transport unavailable`, still with the code `engine` and exit 1. `ghostly chat transport <chat> iroh` answers as before (`refused`, `details.reason: app-lacks`, exit 1).
