---
section: Fixed / Relays
---
- A self-hosted Pkarr relay with `GHOSTLY_RELAY_ORIGINS` set now lets in the Desktop, Android and the CLI. Before, it refused every request that carried no `Origin` header, and only browsers send one, so these apps could neither publish through the relay nor read from it. Their contacts on the web who read only that relay could not find them. The list still turns away a web page from an origin it does not name.
