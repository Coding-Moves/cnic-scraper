# Contributing

Thanks for helping improve CNIC Scraper. Contributions to OCR accuracy, API
reliability, accessibility, documentation, and security are welcome.

## Set up locally

- Use Node.js 20.9 or newer.
- Run `npm ci` to install dependencies.
- Run `npm run typecheck` and `npm test` before opening a pull request.
- For the HTTP API, run `npm run start:api` after building with `npm run build`.

## Pull requests

- Keep each pull request focused and describe the user-visible behavior.
- Include tests for new parsing and API behavior where practical.
- Do not add real identity documents, OCR text, CNIC numbers, addresses, or
  other personal information to fixtures, issues, logs, or screenshots. Use
  synthetic test data.
- Do not claim that OCR proves identity or that a card is authentic.
- Do not add third-party OCR or paid API dependencies without discussing them
  in the pull request.

## Reporting a security issue

Please do not post a real identity document or an exploitable security issue in
a public GitHub issue. Contact [contact@codingmoves.com](mailto:contact@codingmoves.com)
with a short description and a safe reproduction. See [SECURITY.md](SECURITY.md).
