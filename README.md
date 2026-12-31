# CNIC Scraper

An open-source Node.js and TypeScript OCR library plus a small HTTP API for reading supported text from Pakistani CNIC images and two-page PDFs. The API returns typed JSON and does not need an API key.

CNIC Scraper reads document text. It does **not** contact NADRA, establish that a card is authentic, perform biometric matching, or prove who uploaded it.

## What is in this repository

- `src/`: reusable TypeScript library using Sharp, `pdf-to-img`, and Tesseract.js.
- `api/server.mjs`: Express and Multer JSON API used locally and in the container.
- `api/worker.mjs`: Cloudflare Worker gateway for browser-origin checks, request limits, and forwarding to the Node container.
- `api/openapi.json`: OpenAPI 3.1 specification.
- `Dockerfile` and `wrangler.jsonc`: Cloudflare Containers deployment.
- `CONTRIBUTING.md`, `SECURITY.md`, and `LICENSE`: project policies and MIT license.

## Public HTTP API

The planned public endpoint is `https://cnic-scraper.codingmoves.com`. It accepts one `multipart/form-data` request and returns the result in the same HTTP response. There is no webhook because a webhook is not useful for a user waiting on one upload; callbacks would require extra signature, retry, and storage rules.

The endpoint is available once the Cloudflare deployment and custom domain are enabled. Until then, use the local API or install the library below.

### Upload two images

```sh
curl -X POST "https://cnic-scraper.codingmoves.com/v1/verify" \
  -F "front=@front.jpg" \
  -F "back=@back.jpg"
```

### Upload one two-page PDF

```sh
curl -X POST "https://cnic-scraper.codingmoves.com/v1/verify" \
  -F "pdf=@cnic-two-pages.pdf"
```

- One PDF, maximum 15 MB, exactly two pages; or one front and one back image, maximum 10 MB each.
- JPG, PNG, WebP, TIFF, and BMP images are accepted by the scanner.
- `GET /healthz` reports service readiness. `GET /openapi.json` returns the API schema.
- Browser CORS is public and does not permit credentials or cookies; server-side clients can call the endpoint directly.
- Public requests have an approximate limit of 10 verification calls per minute per source IP. This is an abuse guard, not an authentication or billing boundary.
- The API returns a JSON error object with an HTTP status for invalid, blurry, missing-side, or unreadable uploads.

The JSON response includes:

```json
{
  "schemaVersion": 1,
  "cnicNumber": "00000-0000000-0",
  "cnicNumberDigits": "0000000000000",
  "fullName": "Example Person",
  "fatherName": null,
  "dateOfBirth": "2000-01-31",
  "gender": "female",
  "currentAddress": null,
  "permanentAddress": null,
  "portraitImage": { "mimeType": "image/jpeg", "base64": "..." },
  "sharpness": { "front": 120.5, "back": 98.25 }
}
```

CNIC numbers stay strings so leading zeroes are preserved. Dates use ISO `YYYY-MM-DD`; unreadable or unavailable optional fields are `null`. English OCR is supported; addresses printed only in Urdu may not be extracted. The portrait is a cropped JPEG encoded as base64.

## Use the library in your own backend

Requires Node.js 20.9 or newer. Install from GitHub:

```sh
npm install git+https://github.com/Coding-Moves/cnic-scraper.git
```

Then call it from trusted server code:

```ts
import { readFile } from "node:fs/promises";
import { scanCnicFiles, serializeCnicResult } from "cnic-scraper";

const result = await scanCnicFiles([
  { name: "front.jpg", buffer: await readFile(frontPath) },
  { name: "back.jpg", buffer: await readFile(backPath) },
]);

return Response.json(serializeCnicResult(result));
```

Never import this package into browser code. Keep files and results on the server, enforce your own authentication and access controls, and avoid logging OCR text or CNIC identifiers.

## Run locally

```sh
npm ci
npm run typecheck
npm test
npm run start:api
```

The API listens on `http://localhost:8080`. For local browser development, the API allows requests from `http://localhost:3000` and `http://127.0.0.1:3000`.

## Privacy and use limits

The hosted API processes uploads in memory. The application does not save document files or extracted fields to a database or object store and does not intentionally log request bodies, OCR text, CNIC numbers, or image contents. It clears input and returned image buffers after preparing the response where the runtime permits. Cloudflare still processes connection and security metadata needed to run and protect the service.

Ask for permission before uploading another person's identity document. OCR can misread data. Do not use this tool as the sole basis for account, housing, eligibility, or financial decisions.

## Cloudflare deployment

The API uses a Cloudflare Worker gateway and a singleton Cloudflare Container running standard Node.js. The container disables outbound Internet access, and the route is configured as `cnic-scraper.codingmoves.com`.

Cloudflare Containers currently require the Workers Paid plan. Cloudflare lists that plan at USD $5/month, with included container usage and additional usage-based charges after the included allowances. Check the [current Cloudflare Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/) before enabling it; this repository does not change your plan or deploy by itself.

To enable automated deployment:

1. Confirm that the `codingmoves.com` zone is active in the intended Cloudflare account and the Workers Paid plan is enabled.
2. In the `Coding-Moves` organization, add the GitHub Actions secret `CLOUDFLARE_API_TOKEN` and Actions variable `CLOUDFLARE_ACCOUNT_ID`. Give both access to public repositories so this public repository can use them. The token needs only the Cloudflare permissions required to build and deploy this Worker and its Container.
3. Push or merge an approved change to `main`. CI typechecks, tests, builds the Docker image, and validates the Wrangler deployment. After those checks pass, a push to `main` deploys the Worker and Container automatically. The workflow fails with a clear error if either organization setting is missing or unavailable.
4. Merge the website change after the API is live; its Cloudflare deployment build points the browser demo at `https://cnic-scraper.codingmoves.com`.
5. Check `GET /healthz`, `GET /openapi.json`, the website demo, and Cloudflare logs using synthetic or consented test documents.

Do not put Cloudflare tokens in source files or pull request comments.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Tests and screenshots must use synthetic data. Never add a real CNIC image, number, address, or OCR output to this repository.
