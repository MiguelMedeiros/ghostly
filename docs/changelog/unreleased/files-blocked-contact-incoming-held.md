---
section: Fixed / Files
---
- A file still arriving from a contact when you block them now says so: its bubble reads "You blocked this contact. Unblock them to receive it", with no Ask again, Resume or Pause, and it no longer holds room on this device that other contacts' files are asked about for. What arrived stays: unblock them and Ask again goes on from there, after a restart too. Before, it read as transferring for good and Ask again did nothing.
- CLI: `file request`, `file resume` and `file accept` of such a file are now `refused` (exit 1, `details.reason: "blocked"`) instead of answering as if it went on (exit 0); its transfer and its `file.stage` event carry `blocked: true`.
