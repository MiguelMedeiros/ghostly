---
section: Fixed / CLI
---
- `ghostly pay --amount` and `--max-fee`, and `ghostly chat pay-request --max-fee`, take whole sats (`--amount` from 1,
  `--max-fee` from 0). Another number is now a usage error (exit 2, `--json` `{"error":{"code":"usage","message":"..."}}`)
  that names the flag, before the profile opens. Before, the profile opened first and the answer was `bad_request`
  (exit 1) in the API's words ("amount must be a number from 1 to 9007199254740991"); `--max-fee -1` or `0.5` reached
  the API, which refused `-1` only after the mint had quoted the invoice and took `0.5` as a cap, and `--amount 1.5`
  asked the address's server for an invoice.
