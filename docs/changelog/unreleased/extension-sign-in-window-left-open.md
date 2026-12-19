---
section: Fixed / Identities
---
- In the browser extension, cancelling the sign-in for an identity proof (an account at a provider, or Bluesky / AT Protocol) now says that Chrome's sign-in window is still open and should be closed: the extension cannot close that window, and signing in there afterwards does nothing. Cancel on a provider's sign-in now goes back to the form with that line instead of closing the dialog; Keep while a Bluesky proof's record is being taken down says it too.
