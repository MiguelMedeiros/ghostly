---
section: Fixed / CLI
---
- `ghostly engine <method> <json-params>` with JSON that is not an object (`[]`, `"hi"`, `null`, `42`) is now a usage
  error (exit 2, "The parameters must be JSON (an object)") before the profile opens, as JSON it cannot read already
  was. Before, the profile opened first (online, for a call that writes) and the answer was `bad_request` (exit 1) in
  the socket's words, "params must be an object".
