---
section: For developers / Tests
---
- The release's npm checks (`@ghostlytools/cli installs from npm`, `@ghostlytools/sdk installs from npm`) wait up to 20 minutes for npm to serve the new version, no longer about 4: npm took 5 to 13 minutes to serve each new CLI, so the CLI check was red on every release until someone ran it again.
