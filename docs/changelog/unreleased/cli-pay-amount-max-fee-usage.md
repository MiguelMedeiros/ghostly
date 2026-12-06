---
section: Fixed / CLI
---
- `ghostly pay --amount` and `--max-fee`, and `ghostly chat pay-request --max-fee`, take whole sats (`--amount` from 1,
  `--max-fee` from 0). Another number is now a usage error (exit 2) that names the flag, before the profile opens.
  Before, the profile opened first and the answer was `bad_request` (exit 1) in the API's words ("amount must be a
  number from 1 to 9007199254740991"); with an invoice it came only after the mint had quoted it, `--max-fee -1` was
  refused as "more than the -1 allowed" after a quote, and `--amount 1.5` asked the address's server for an invoice.
