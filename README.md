# CNIC Scraper by Coding Moves

**CNIC Scraper** is an open-source Node.js and TypeScript OCR library with a free hosted JSON API for reading structured text from Pakistani CNIC images and two-page PDFs—no API key required.

- **Try it live**: [CNIC Scraper by Coding Moves](https://codingmoves.com/lab/cnic-scraper/)
- **Hosted API**: `https://cnic-scraper.codingmoves.com/v1/verify`
- **OpenAPI 3.1 schema**: `https://cnic-scraper.codingmoves.com/openapi.json`

CNIC Scraper reads document text. It does **not** contact NADRA, confirm that a card is authentic, perform biometric matching, or prove who uploaded it.

## Hosted API

The hosted API is `https://cnic-scraper.codingmoves.com`. Visiting its root redirects to the [Coding Moves Lab upload page](https://codingmoves.com/lab/cnic-scraper/); the API endpoint remains stable for integrations.

```sh
# Two images
curl -X POST "https://cnic-scraper.codingmoves.com/v1/verify" \
  -F "front=@front.jpg" \
  -F "back=@back.jpg"

# One two-page PDF
curl -X POST "https://cnic-scraper.codingmoves.com/v1/verify" \
  -F "pdf=@cnic-two-pages.pdf"
```

- Send either one two-page PDF up to 4 MiB, or one front and one back image up to 2 MiB each. These limits keep a multipart upload below Vercel's request-size ceiling on the current no-cost setup.
- JPG, PNG, WebP, TIFF, and BMP images are supported by the OCR library.
- `GET /healthz` reports service readiness. `GET /openapi.json` returns the API schema.
- Browser CORS is public and does not allow credentials or cookies. Server-side clients can call the API directly.
- A best-effort limit allows 10 verification requests per minute per IP address in each active serverless instance. It is an abuse guard, not authentication or billing enforcement.
- CNIC numbers are returned as strings so leading zeroes remain intact. Dates use ISO `YYYY-MM-DD`; fields that OCR cannot read are `null`. Urdu-only addresses on Smart CNICs are extracted on a best-effort basis using Tesseract `urd`.

### One-request JavaScript example

The hosted endpoint needs no API key. Send a single `multipart/form-data` request and read the JSON result:

```js
import { readFile } from "node:fs/promises";

const form = new FormData();
form.set("front", new Blob([await readFile("front.jpg")], { type: "image/jpeg" }), "front.jpg");
form.set("back", new Blob([await readFile("back.jpg")], { type: "image/jpeg" }), "back.jpg");

const response = await fetch("https://cnic-scraper.codingmoves.com/v1/verify", {
  method: "POST",
  body: form,
});

const payload = await response.json();
if (!response.ok) throw new Error(payload.error?.message ?? "CNIC processing failed");
console.log(payload);
```

For a PDF, set `form.set("pdf", new Blob([await readFile("cnic.pdf")], { type: "application/pdf" }), "cnic.pdf")` instead of the two image fields. Do not set the multipart `Content-Type` header manually; `fetch` adds the boundary.

### Live progress in the same request

The Lab upload page requests a newline-delimited JSON stream from the same `/v1/verify` endpoint. It shows actual scanner events for preparing pages, checking clarity, reading the card sides, and extracting fields—without a second polling request. The final stream line is either `{ "type": "result", "result": ... }` or `{ "type": "error", "status": ..., "error": ... }`. To use it in another client, send `Accept: application/x-ndjson` and read each response line. Omitting that header keeps the simple single-JSON response shown above.

The response contains `schemaVersion`, `cnicNumber`, `cnicNumberDigits`, `fullName`, `fatherName`, `dateOfBirth`, `gender`, `currentAddress`, `permanentAddress`, `portraitImage`, and front/back sharpness scores. The portrait is a cropped JPEG encoded as base64.

## Use the library in your own backend

Requires Node.js 20.9 or newer. Install from GitHub:

```sh
npm install git+https://github.com/Coding-Moves/cnic-scraper.git
```

```ts
import { readFile } from "node:fs/promises";
import { scanCnicFiles, serializeCnicResult } from "cnic-scraper";

const result = await scanCnicFiles([
  { name: "front.jpg", buffer: await readFile(frontPath) },
  { name: "back.jpg", buffer: await readFile(backPath) },
]);

return Response.json(serializeCnicResult(result));
```

Never import this package into browser code. Keep documents and results on a trusted server, enforce your own access controls, and avoid logging OCR text or CNIC identifiers. The library accepts larger files than the hosted endpoint; apps using the hosted endpoint must stay within the limits above.

## Run locally

```sh
npm ci
npm run typecheck
npm test
npm run start:api
```

The API listens on `http://localhost:8080`.

## Deployment

The HTTP API runs as a Node.js Express function on Vercel. The root `index.js` exports the Express app, and Vercel's Git integration can create preview deployments for pull requests and production deployments from the configured production branch. No GitHub Actions deployment token is needed.

To connect it:

1. Import `Coding-Moves/cnic-scraper` as a Vercel project with the repository root as the project root.
2. Keep pull request previews enabled so changes can be checked before merging. Use `/healthz`, `/openapi.json`, and synthetic files under the upload limits for checks.
3. After the production deployment is ready, add `cnic-scraper.codingmoves.com` in the Vercel project's Domains settings.
4. In Cloudflare DNS, create the CNAME record with the exact target Vercel displays. Leave the record DNS-only until Vercel verifies it. The main website can remain hosted on Cloudflare.

The signed-in Vercel account is currently on Hobby. Check Vercel's current plan terms before using that account to run a public Coding Moves production service; this project does not upgrade a plan or incur charges. The API's base URL is configured once as `https://cnic-scraper.codingmoves.com`; clients should use the `/v1/verify` path instead of adding extra hostnames or DNS records.

## Privacy and use limits

The API processes uploads in memory and does not save documents or extracted fields to a database or object store. It avoids logging OCR text, CNIC numbers, or image contents and clears input and processed image buffers after preparing a response where the runtime permits. Vercel and Cloudflare still process network and security metadata needed to run the service.

Ask permission before uploading another person's identity document. OCR can make mistakes. Do not use this tool as the sole basis for account, housing, eligibility, or financial decisions.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Use synthetic data in tests and screenshots. Never add a real CNIC image, number, address, or OCR output to this repository.
