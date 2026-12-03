---
section: Fixed / CLI
---
- A call placed with `ghostly call start` that the contact answered, and whose connection was still coming up when their app closed and called again, now ends as `remote-hangup` and rings their new call (`call.incoming`), as the apps do. Before, their new call was dropped: it never rang here and ran out to "No answer" there, while this side's call kept offering again until it failed.
