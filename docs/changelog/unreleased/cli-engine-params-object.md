---
section: Fixed / CLI
---
- `ghostly engine <method> <json-params>` (or `-`) given JSON that is no object (`5`, `null`, `[1]`, `"x"`, `true`) is a usage error (exit 2) before the profile opens, "The parameters must be JSON (an object), not a number", as JSON that does not parse already was. Before, a one-shot opened the profile (online, for a call that is not a read) and failed `bad_request` (exit 1) with "params must be an object".
